import { FocusDeadline } from './focus-deadline.js';
import type {
  BuildFocusedKinshipResult,
  BuildKinshipResult,
  GraphNodeId,
  KinshipBoundaryParent,
  KinshipFocusOptions,
  KinshipFocusSource,
  KinshipComponent,
  KinshipGraphEdge,
  KinshipGraphNode,
  KinshipIndividualNode,
  KinshipInput,
  KinshipIssue,
  KinshipPairInput,
  KinshipParrotInput,
  ParentRole,
} from './model.js';

interface NormalizedParrot {
  readonly id: string;
  readonly fatherId?: string;
  readonly motherId?: string;
  readonly gender: 'male' | 'female' | 'unknown';
}

interface NormalizedPair {
  readonly id: string;
  readonly maleId: string;
  readonly femaleId: string;
}

interface ValidatedInput {
  readonly parrots: readonly NormalizedParrot[];
  readonly pairs: readonly NormalizedPair[];
  readonly issues: KinshipIssue[];
}

interface MutableFamily {
  readonly id: GraphNodeId;
  maleId?: string;
  femaleId?: string;
  readonly childIds: string[];
  readonly pairIds: string[];
  readonly missingParentRoles: ParentRole[];
  hasParentage: boolean;
  hasPair: boolean;
}

interface LineageOrder {
  readonly lineageDepthByIndividualId: ReadonlyMap<string, number>;
  readonly cycles: readonly {
    readonly individualIds: readonly string[];
    readonly path: readonly string[];
  }[];
}

interface ComponentAssignment {
  readonly components: readonly KinshipComponent[];
}

/**
 * Builds a renderer-neutral pedigree graph from Naviary Parrot records and
 * optional Pair records.
 */
export class Kinship<
  TParrot extends KinshipParrotInput = KinshipParrotInput,
  TPair extends KinshipPairInput = KinshipPairInput,
> {
  readonly #input: readonly TParrot[] | KinshipInput<TParrot, TPair>;

  constructor(input: readonly TParrot[] | KinshipInput<TParrot, TPair>) {
    this.#input = input;
  }

  /** Read one bounded biological lineage from a caller-owned, indexed data source. */
  static async focus(source: KinshipFocusSource, options: KinshipFocusOptions): Promise<BuildFocusedKinshipResult> {
    const { id, depth, maxIndividuals = 2_000, maxResultBytes = 1_048_576, timeoutMs = 5_000, signal } = options ?? {};
    if (
      typeof id !== 'string' ||
      !id ||
      !Kinship.isFocusedIdSizeValid(id) ||
      id !== id.trim() ||
      !Number.isInteger(depth) ||
      depth < 0 ||
      depth > 32 ||
      !Number.isInteger(maxIndividuals) ||
      maxIndividuals < 1 ||
      maxIndividuals > 10_000 ||
      !Number.isInteger(maxResultBytes) ||
      maxResultBytes < 1_024 ||
      maxResultBytes > 8_388_608 ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 60_000 ||
      (signal !== undefined &&
        (typeof signal?.throwIfAborted !== 'function' ||
          typeof signal.addEventListener !== 'function' ||
          typeof signal.removeEventListener !== 'function'))
    ) {
      return {
        ok: false,
        issues: [
          {
            severity: 'error',
            code: 'INVALID_INPUT',
            message:
              'Focus requires a valid trimmed id, integer depth (0–32), individual limit (1–10,000), byte limit (1,024–8,388,608), timeoutMs (1–60,000), and an optional AbortSignal.',
          },
        ],
      };
    }
    signal?.throwIfAborted();
    if (typeof source?.getByIds !== 'function' || typeof source?.getChildren !== 'function') {
      return {
        ok: false,
        issues: [
          {
            severity: 'error',
            code: 'INVALID_FOCUS_SOURCE',
            message: 'The focus source must implement getByIds and getChildren.',
          },
        ],
      };
    }

    const deadline = new FocusDeadline(timeoutMs, signal);
    try {
      const result = await Kinship.collectFocus(source, id, depth, maxIndividuals, maxResultBytes, deadline);
      deadline.check();
      const limited = Kinship.limitFocusResult(result, maxResultBytes);
      deadline.check();
      return limited;
    } finally {
      deadline.dispose();
    }
  }

  private static async collectFocus(
    source: KinshipFocusSource,
    id: string,
    depth: number,
    maxIndividuals: number,
    maxResultBytes: number,
    deadline: FocusDeadline,
  ): Promise<BuildFocusedKinshipResult> {
    const overBudget = {
      ok: false,
      issues: [
        {
          severity: 'error',
          code: 'FOCUS_LIMIT_EXCEEDED',
          message: `The focused lineage exceeds the limit of ${maxIndividuals} individuals. Reduce the depth or increase the limit.`,
          individualId: id,
        },
      ],
    } as const;
    const records = new Map<string, NormalizedParrot>();
    const missing = new Set<string>();
    const represented = new Set([id]);
    const expandedFamilies = new Set<string>();
    const queriedChildParents = new Set<string>();
    const ancestorIds = new Set([id]);
    const descendantIds = new Set([id]);
    let invalidBatchIssues: KinshipIssue[] | undefined;
    let ancestors = [id];
    let descendantParents = new Set<string>();

    for (let generation = 0; generation <= depth; generation++) {
      const toRead = new Set(ancestors);
      const nextDescendants = new Set<string>();
      if (generation === 0) nextDescendants.add(id);

      if (descendantParents.size > 0) {
        // A child can reappear through another parent or already be a known ancestor.
        // Reserve room for these overlaps before asking the source for one overflow sentinel.
        let limit = maxIndividuals - represented.size + 1;
        const expectedChildren = new Set<string>();
        represented.forEach((knownId) => {
          const known = records.get(knownId);
          if (
            known &&
            ((known.fatherId && descendantParents.has(known.fatherId)) ||
              (known.motherId && descendantParents.has(known.motherId)))
          ) {
            expectedChildren.add(knownId);
            limit++;
          } else if (!known && !missing.has(knownId)) {
            limit++;
          }
        });
        const children = await deadline.read((signal) =>
          source.getChildren([...descendantParents].sort(), limit, signal),
        );
        if (!Array.isArray(children) || children.length > limit) {
          return {
            ok: false,
            issues: [
              {
                severity: 'error',
                code: 'INVALID_FOCUS_SOURCE',
                message: 'getChildren must return an array within the requested limit.',
              },
            ],
          };
        }
        if (children.length === limit) return overBudget;
        const batch = new Kinship(children).validateInput(true);
        if (batch.issues.length) {
          invalidBatchIssues = batch.issues;
          break;
        }
        const inconsistent = batch.parrots.some((child) => {
          const prior = records.get(child.id);
          expectedChildren.delete(child.id);
          return (
            (!(child.fatherId && descendantParents.has(child.fatherId)) &&
              !(child.motherId && descendantParents.has(child.motherId))) ||
            missing.has(child.id) ||
            (!prior &&
              ((child.fatherId && queriedChildParents.has(child.fatherId)) ||
                (child.motherId && queriedChildParents.has(child.motherId)))) ||
            (prior &&
              (prior.fatherId !== child.fatherId || prior.motherId !== child.motherId || prior.gender !== child.gender))
          );
        });
        if (inconsistent || expectedChildren.size) {
          return {
            ok: false,
            issues: [
              {
                severity: 'error',
                code: 'INVALID_FOCUS_SOURCE',
                message: 'getChildren returned an unrelated record or contradicted an earlier read.',
              },
            ],
          };
        }
        descendantParents.forEach((parentId) => queriedChildParents.add(parentId));
        batch.parrots.forEach((child) => {
          records.set(child.id, child);
          represented.add(child.id);
          expandedFamilies.add(child.id);
          if (!descendantIds.has(child.id)) nextDescendants.add(child.id);
          descendantIds.add(child.id);
          // Both parents define the actual sibling junction. A co-parent never becomes a traversal frontier here.
          if (child.fatherId) toRead.add(child.fatherId);
          if (child.motherId) toRead.add(child.motherId);
        });
      }

      toRead.forEach((individualId) => represented.add(individualId));
      if (represented.size > maxIndividuals) return overBudget;
      const pending = new Set(
        [...toRead].filter((individualId) => !records.has(individualId) && !missing.has(individualId)),
      );
      if (pending.size > 0) {
        const matches = await deadline.read((signal) => source.getByIds([...pending].sort(), signal));
        if (!Array.isArray(matches) || matches.length > pending.size) {
          return {
            ok: false,
            issues: [
              {
                severity: 'error',
                code: 'INVALID_FOCUS_SOURCE',
                message: 'getByIds must return at most one record for each requested id.',
              },
            ],
          };
        }
        const batch = new Kinship(matches).validateInput(true);
        if (batch.issues.length) {
          invalidBatchIssues = batch.issues;
          break;
        }
        const unexpected = batch.parrots.some(
          (record) =>
            !pending.has(record.id) ||
            (record.fatherId && queriedChildParents.has(record.fatherId)) ||
            (record.motherId && queriedChildParents.has(record.motherId)),
        );
        if (unexpected) {
          return {
            ok: false,
            issues: [
              {
                severity: 'error',
                code: 'INVALID_FOCUS_SOURCE',
                message: 'getByIds returned an unrequested individual or contradicted a completed child lookup.',
              },
            ],
          };
        }
        batch.parrots.forEach((record) => records.set(record.id, record));
        pending.forEach((individualId) => {
          if (!records.has(individualId)) missing.add(individualId);
        });
      }
      if (generation === 0 && !records.has(id)) {
        return {
          ok: false,
          issues: [
            {
              severity: 'error',
              code: 'FOCUS_NOT_FOUND',
              message: 'The focus individual does not exist in the supplied source.',
              individualId: id,
            },
          ],
        };
      }
      if (generation === depth) break;

      const nextAncestors: string[] = [];
      ancestors.forEach((individualId) => {
        const record = records.get(individualId);
        if (!record) return;
        expandedFamilies.add(individualId);
        [record.fatherId, record.motherId].forEach((parentId) => {
          if (parentId && !ancestorIds.has(parentId)) {
            ancestorIds.add(parentId);
            nextAncestors.push(parentId);
            represented.add(parentId);
          }
        });
      });
      if (represented.size > maxIndividuals) return overBudget;
      ancestors = nextAncestors;
      descendantParents = nextDescendants;
      if (!ancestors.length && !descendantParents.size) break;
    }

    if (invalidBatchIssues) {
      // The adapter supplied malformed rows before their membership could be verified.
      // Retain actionable field/error codes without echoing possibly unrelated data.
      return {
        ok: false,
        issues: invalidBatchIssues.map(({ severity, code, field, individualId }) => ({
          severity,
          code,
          message: 'The focus source returned an invalid topology record.',
          ...(field && { field }),
          ...(individualId && represented.has(individualId) && { individualId }),
        })),
      };
    }
    const boundaryParents: KinshipBoundaryParent[] = [];
    const ordered = [...records.values()].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const projected = ordered.map<NormalizedParrot>((record) => {
      if (expandedFamilies.has(record.id)) return record;
      (['fatherId', 'motherId'] as const).forEach((field) => {
        const parentId = record[field];
        if (parentId) boundaryParents.push({ individualId: record.id, field, parentId });
      });
      // Clip the entire parent junction: hiding just one side would fabricate a missing parent.
      return { id: record.id, gender: record.gender };
    });
    if (boundaryParents.some((link) => represented.has(link.parentId))) {
      // Multiple paths can meet at the depth boundary. Even a clipped edge must not hide a
      // cycle or contradictory parent roles wholly within the observed individuals.
      const observed = ordered.map((record) => ({
        id: record.id,
        gender: record.gender,
        ...(record.fatherId && represented.has(record.fatherId) && { fatherId: record.fatherId }),
        ...(record.motherId && represented.has(record.motherId) && { motherId: record.motherId }),
      }));
      const failure = new Kinship(observed).project(true);
      if (failure) return failure;
    }

    const topology = new Kinship(projected);
    let requiredBytes = 0;
    const oversized = projected.some((bird) => {
      const own = Kinship.focusResultBytes(bird.id, maxResultBytes);
      // An individual ID occurs in its raw field, its node ID and the component's member list.
      requiredBytes += 3 * own;
      const father = bird.fatherId ? Kinship.focusResultBytes(bird.fatherId, maxResultBytes) : 0;
      const mother = bird.motherId ? Kinship.focusResultBytes(bird.motherId, maxResultBytes) : 0;
      if (father || mother) {
        const family = father && mother ? father + mother : own + father + mother;
        // A child edge carries both endpoint IDs in its edge ID and its endpoint fields.
        requiredBytes += 2 * (own + family);
        // Each single-parent child has its own junction, component entry and partner edge.
        if (!father || !mother) requiredBytes += 4 * family + 2 * (father + mother);
      }
      return requiredBytes > maxResultBytes;
    });
    // This lower bound omits structural overhead. It can prove overflow but never acceptance.
    // Preserve a compact domain error even when a successful graph could not fit.
    if (oversized) return topology.project(true) ?? Kinship.focusResultTooLarge(maxResultBytes);
    const result = topology.build();
    return result.ok ? { ...result, scope: { id, depth, boundaryParents } } : result;
  }

  build(): BuildKinshipResult {
    return this.project(false);
  }

  private project(validationOnly: true): Extract<BuildKinshipResult, { ok: false }> | null;
  private project(validationOnly: false): BuildKinshipResult;
  private project(validationOnly: boolean): BuildKinshipResult | null {
    const validated = this.validateInput();
    const issues = [...validated.issues];

    if (issues.some((issue) => issue.severity === 'error')) {
      const sortedIssues = issues
        .map((issue) => ({ issue, sortKey: JSON.stringify(issue) }))
        .sort((left, right) => (left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0))
        .map(({ issue }) => issue);
      return { ok: false, issues: sortedIssues };
    }

    const parrotsById = validated.parrots.reduce<Map<string, NormalizedParrot>>((records, parrot) => {
      records.set(parrot.id, parrot);
      return records;
    }, new Map());

    const individualIds = validated.parrots.reduce<Set<string>>((ids, parrot) => {
      ids.add(parrot.id);
      if (parrot.fatherId) ids.add(parrot.fatherId);
      if (parrot.motherId) ids.add(parrot.motherId);
      return ids;
    }, new Set());

    validated.pairs.forEach((pair) => {
      individualIds.add(pair.maleId);
      individualIds.add(pair.femaleId);
    });

    [...individualIds]
      .filter((individualId) => !parrotsById.has(individualId))
      .sort()
      .forEach((individualId) => {
        issues.push({
          severity: 'warning',
          code: 'UNRESOLVED_INDIVIDUAL',
          message: `Individual "${individualId}" is referenced but was not included in the Parrot input.`,
          individualId,
        });
      });

    const parentsByChildId = new Map<string, string[]>();
    const childrenByParentId = new Map<string, string[]>();

    validated.parrots.forEach((parrot) => {
      const parentIds = [parrot.fatherId, parrot.motherId].filter(
        (individualId): individualId is string => individualId !== undefined,
      );

      if (parentIds.length > 0) {
        parentsByChildId.set(parrot.id, parentIds);
      }

      parentIds.forEach((parentId) => {
        const childIds = childrenByParentId.get(parentId);
        if (childIds) childIds.push(parrot.id);
        else childrenByParentId.set(parentId, [parrot.id]);
      });

      const father = parrot.fatherId ? parrotsById.get(parrot.fatherId) : undefined;
      const mother = parrot.motherId ? parrotsById.get(parrot.motherId) : undefined;

      if (father?.gender === 'female') {
        issues.push({
          severity: 'warning',
          code: 'PARENT_GENDER_CONFLICT',
          message: `Individual "${father.id}" is used as father of "${parrot.id}" but is recorded as female.`,
          individualId: parrot.id,
          field: 'fatherId',
          relatedIds: [father.id],
        });
      }

      if (mother?.gender === 'male') {
        issues.push({
          severity: 'warning',
          code: 'PARENT_GENDER_CONFLICT',
          message: `Individual "${mother.id}" is used as mother of "${parrot.id}" but is recorded as male.`,
          individualId: parrot.id,
          field: 'motherId',
          relatedIds: [mother.id],
        });
      }
    });

    validated.pairs.forEach((pair) => {
      const male = parrotsById.get(pair.maleId);
      const female = parrotsById.get(pair.femaleId);

      if (male?.gender === 'female') {
        issues.push({
          severity: 'warning',
          code: 'PAIR_GENDER_CONFLICT',
          message: `Pair "${pair.id}" uses "${male.id}" as male but the Parrot is recorded as female.`,
          pairId: pair.id,
          field: 'maleId',
          relatedIds: [male.id],
        });
      }

      if (female?.gender === 'male') {
        issues.push({
          severity: 'warning',
          code: 'PAIR_GENDER_CONFLICT',
          message: `Pair "${pair.id}" uses "${female.id}" as female but the Parrot is recorded as male.`,
          pairId: pair.id,
          field: 'femaleId',
          relatedIds: [female.id],
        });
      }
    });

    const firstChildByParentId = new Map<string, NormalizedParrot>();
    const familiesById = new Map<GraphNodeId, MutableFamily>();

    validated.parrots.forEach((parrot) => {
      if (!parrot.fatherId && !parrot.motherId) return;

      // Focus validation operates on biological records only. It can skip all junction
      // and edge allocation while still checking parent roles and cycles.
      let family: MutableFamily | undefined;
      if (!validationOnly) {
        const knownParentIds = [parrot.fatherId, parrot.motherId]
          .filter((individualId): individualId is string => individualId !== undefined)
          .sort();

        const familyId =
          knownParentIds.length === 2
            ? `family:${JSON.stringify(['partners', ...knownParentIds])}`
            : `family:${JSON.stringify([
                'single-parent',
                parrot.fatherId ? 'father' : 'mother',
                knownParentIds[0],
                parrot.id,
              ])}`;

        family =
          familiesById.get(familyId) ??
          ({
            id: familyId,
            childIds: [],
            pairIds: [],
            missingParentRoles: [],
            hasParentage: false,
            hasPair: false,
          } satisfies MutableFamily);

        familiesById.set(familyId, family);
      }
      const expectedPartners = [
        parrot.fatherId ? ({ field: 'fatherId', individualId: parrot.fatherId } as const) : undefined,
        parrot.motherId ? ({ field: 'motherId', individualId: parrot.motherId } as const) : undefined,
      ].filter((partner) => partner !== undefined);

      const conflictingPartners = expectedPartners.filter((partner) => {
        const firstChild = firstChildByParentId.get(partner.individualId);
        return firstChild !== undefined && firstChild[partner.field] !== partner.individualId;
      });

      if (conflictingPartners.length > 0) {
        const declarations = conflictingPartners.map(({ field, individualId }) => {
          const child = firstChildByParentId.get(individualId)!;
          return `"${individualId}" is listed as ${field === 'fatherId' ? 'mother' : 'father'} of "${child.id}"`;
        });
        issues.push({
          severity: 'error',
          code: 'PARENT_ROLE_CONFLICT',
          message: `Parent roles on "${parrot.id}" conflict with recorded parentage because ${declarations.join(' and ')}.`,
          individualId: parrot.id,
          ...(conflictingPartners.length === 1 ? { field: conflictingPartners[0]!.field } : {}),
          relatedIds: conflictingPartners.map((partner) => partner.individualId).sort(),
        });
      }

      expectedPartners.forEach((partner) => {
        const firstChild = firstChildByParentId.get(partner.individualId);
        if (firstChild && firstChild[partner.field] !== partner.individualId) return;
        if (!firstChild) firstChildByParentId.set(partner.individualId, parrot);
        if (!family) return;
        if (partner.field === 'fatherId') {
          family.maleId = partner.individualId;
        } else {
          family.femaleId = partner.individualId;
        }
      });

      if (!family) return;
      if (!parrot.fatherId) family.missingParentRoles.push('father');
      if (!parrot.motherId) family.missingParentRoles.push('mother');

      family.childIds.push(parrot.id);
      family.hasParentage = true;
    });

    const firstPairByPartnerId = new Map<string, NormalizedPair>();

    validated.pairs.forEach((pair) => {
      const partnerIds = [pair.maleId, pair.femaleId].sort();
      const familyId = `family:${JSON.stringify(['partners', ...partnerIds])}`;
      const family =
        familiesById.get(familyId) ??
        ({
          id: familyId,
          childIds: [],
          pairIds: [],
          missingParentRoles: [],
          hasParentage: false,
          hasPair: false,
        } satisfies MutableFamily);

      const declaredPartners = [
        { field: 'maleId', parentField: 'fatherId', individualId: pair.maleId },
        { field: 'femaleId', parentField: 'motherId', individualId: pair.femaleId },
      ] as const;
      const pairRoleConflicts = declaredPartners.filter((partner) => {
        const firstPair = firstPairByPartnerId.get(partner.individualId);
        return firstPair !== undefined && firstPair[partner.field] !== partner.individualId;
      });
      const parentageRoleConflicts = declaredPartners.filter((partner) => {
        const firstChild = firstChildByParentId.get(partner.individualId);
        return firstChild !== undefined && firstChild[partner.parentField] !== partner.individualId;
      });
      const hasFamilyRoleConflict = declaredPartners.some((partner) => {
        const currentId = family[partner.field];
        return currentId !== undefined && currentId !== partner.individualId;
      });

      if (pairRoleConflicts.length > 0) {
        const declarations = pairRoleConflicts.map(({ field, individualId }) => {
          const firstPair = firstPairByPartnerId.get(individualId)!;
          return `"${individualId}" is listed as ${field === 'maleId' ? 'female' : 'male'} on Pair "${firstPair.id}"`;
        });
        issues.push({
          severity: 'error',
          code: 'PAIR_ROLE_CONFLICT',
          message: `Pair "${pair.id}" conflicts with recorded Pair roles because ${declarations.join(' and ')}.`,
          pairId: pair.id,
          ...(pairRoleConflicts.length === 1 ? { field: pairRoleConflicts[0]!.field } : {}),
          relatedIds: pairRoleConflicts.map((partner) => partner.individualId).sort(),
        });
      }

      if (parentageRoleConflicts.length > 0) {
        const sourceChildren = [
          ...new Set(parentageRoleConflicts.map(({ individualId }) => firstChildByParentId.get(individualId)!.id)),
        ];
        issues.push({
          severity: family.hasParentage ? 'warning' : 'error',
          code: 'PAIR_ROLE_CONFLICT',
          message: family.hasParentage
            ? `Pair "${pair.id}" reverses the authoritative parent roles for this family.`
            : `Pair "${pair.id}" conflicts with the parent roles recorded for ${sourceChildren.map((id) => JSON.stringify(id)).join(' and ')}.`,
          pairId: pair.id,
          ...(parentageRoleConflicts.length === 1 ? { field: parentageRoleConflicts[0]!.field } : {}),
          relatedIds: parentageRoleConflicts.map((partner) => partner.individualId).sort(),
        });
      }

      declaredPartners.forEach((partner) => {
        if (!firstPairByPartnerId.has(partner.individualId)) {
          firstPairByPartnerId.set(partner.individualId, pair);
        }
      });

      if (pairRoleConflicts.length === 0 && parentageRoleConflicts.length === 0 && !hasFamilyRoleConflict) {
        declaredPartners.forEach((partner) => {
          family[partner.field] = partner.individualId;
        });
      }

      family.pairIds.push(pair.id);
      family.hasPair = true;
      familiesById.set(familyId, family);
    });

    const orderedIndividualIds = [...individualIds].sort();
    const lineageOrder = this.orderLineageDepths(orderedIndividualIds, parentsByChildId, childrenByParentId);
    lineageOrder.cycles.forEach((cycle) => {
      issues.push({
        severity: 'error',
        code: 'PARENTAGE_CYCLE',
        message: `Parentage cycle detected: ${cycle.path.join(' -> ')}.`,
        path: cycle.path,
        relatedIds: cycle.individualIds,
      });
    });

    if (issues.some((issue) => issue.severity === 'error')) {
      const sortedIssues = issues
        .map((issue) => ({ issue, sortKey: JSON.stringify(issue) }))
        .sort((left, right) => (left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0))
        .map(({ issue }) => issue);
      return { ok: false, issues: sortedIssues };
    }

    if (validationOnly) return null;
    const individualNodeIdByIndividualId = new Map<string, GraphNodeId>();
    const nodes: KinshipGraphNode[] = orderedIndividualIds.map<KinshipIndividualNode>((individualId) => {
      const parrot = parrotsById.get(individualId);
      const id = `individual:${JSON.stringify(individualId)}`;
      individualNodeIdByIndividualId.set(individualId, id);
      return {
        id,
        kind: 'individual',
        individualId,
        resolution: parrot ? 'resolved' : 'unresolved',
        gender: parrot?.gender ?? 'unknown',
        lineageDepth: lineageOrder.lineageDepthByIndividualId.get(individualId) ?? 0,
      };
    });

    const edges: KinshipGraphEdge[] = [];
    [...familiesById.values()]
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      .forEach((family) => {
        let lineageDepth = 0;
        (['male', 'female'] as const).forEach((role) => {
          const individualId = role === 'male' ? family.maleId : family.femaleId;
          if (!individualId) return;
          lineageDepth = Math.max(lineageDepth, lineageOrder.lineageDepthByIndividualId.get(individualId) ?? 0);
          edges.push({
            id: `edge:${JSON.stringify(['partner', individualId, family.id])}`,
            kind: 'partner',
            sourceNodeId: individualNodeIdByIndividualId.get(individualId)!,
            targetNodeId: family.id,
            role,
          });
        });

        nodes.push({
          id: family.id,
          kind: 'family',
          // Pair records are normalized in ID order before families are assembled.
          pairIds: family.pairIds,
          origin: family.hasParentage && family.hasPair ? 'both' : family.hasParentage ? 'parentage' : 'pair',
          missingParentRoles: family.missingParentRoles,
          lineageDepth,
        });
        family.childIds.forEach((childId) => {
          edges.push({
            id: `edge:${JSON.stringify(['child', family.id, childId])}`,
            kind: 'child',
            sourceNodeId: family.id,
            targetNodeId: individualNodeIdByIndividualId.get(childId)!,
          });
        });
      });
    edges.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));

    const componentAssignment = this.assignComponents(nodes, edges);

    const sortedIssues = issues
      .map((issue) => ({ issue, sortKey: JSON.stringify(issue) }))
      .sort((left, right) => (left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0))
      .map(({ issue }) => issue);

    return {
      ok: true,
      graph: {
        schemaVersion: 1,
        nodes,
        edges,
        components: componentAssignment.components,
      },
      issues: sortedIssues,
    };
  }

  private static isFocusedIdSizeValid(id: string): boolean {
    // Even a lone UTF-16 surrogate encodes to at most three UTF-8 bytes per code unit.
    if (id.length <= 85) return true;
    let bytes = id.length;
    for (let index = 0; index < id.length && bytes <= 256; index++) {
      const point = id.codePointAt(index)!;
      if (point > 0xffff) {
        bytes += 2;
        index++;
      } else if (point >= 0x800) bytes += 2;
      else if (point >= 0x80) bytes++;
    }
    return bytes <= 256;
  }

  private static limitFocusResult(result: BuildFocusedKinshipResult, maxBytes: number): BuildFocusedKinshipResult {
    return Kinship.focusResultBytes(result, maxBytes) <= maxBytes ? result : Kinship.focusResultTooLarge(maxBytes);
  }

  private static focusResultTooLarge(maxBytes: number): Extract<BuildFocusedKinshipResult, { ok: false }> {
    return {
      ok: false,
      issues: [
        {
          severity: 'error',
          code: 'FOCUS_RESULT_TOO_LARGE',
          message: `The focused result exceeds ${maxBytes} UTF-8 JSON bytes. Reduce the depth or increase maxResultBytes.`,
        },
      ],
    };
  }

  /** Measure only as far as the budget, without making a second copy of a large encoded graph. */
  private static focusResultBytes(value: unknown, remaining: number): number {
    if (typeof value === 'string') {
      let bytes = 2 + value.length;
      for (let index = 0; index < value.length && bytes <= remaining; index++) {
        const point = value.codePointAt(index)!;
        if (point === 0x22 || point === 0x5c) bytes++; // quote and backslash
        else if (point < 0x20) {
          // JSON uses two bytes for \b, \t, \n, \f and \r, six for the other control characters.
          bytes += point >= 8 && point <= 13 && point !== 11 ? 1 : 5;
        } else if (point > 0xffff) {
          bytes += 2;
          index++;
        } else if (point >= 0xd800 && point <= 0xdfff) bytes += 5; // JSON escapes unpaired surrogates.
        else if (point >= 0x800) bytes += 2;
        else if (point >= 0x80) bytes++;
      }
      return bytes;
    }
    if (Array.isArray(value)) {
      let bytes = 2 + Math.max(0, value.length - 1);
      for (let index = 0; index < value.length && bytes <= remaining; index++) {
        bytes += Kinship.focusResultBytes(value[index], remaining - bytes);
      }
      return bytes;
    }
    if (value !== null && typeof value === 'object') {
      let bytes = 2;
      let separator = 0;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        const field = (value as Record<string, unknown>)[key];
        if (field === undefined) continue;
        // All result property names are fixed ASCII schema fields. Source IDs occur only in values.
        bytes += key.length + 3 + separator;
        if (bytes > remaining) break;
        bytes += Kinship.focusResultBytes(field, remaining - bytes);
        if (bytes > remaining) break;
        separator = 1;
      }
      return bytes;
    }
    // The remaining wire fields are finite integers, booleans or null.
    return JSON.stringify(value ?? null).length;
  }

  private validateInput(focused = false): ValidatedInput {
    const issues: KinshipIssue[] = [];
    const rawInput: unknown = this.#input;
    const normalizedInput = Array.isArray(rawInput) ? { parrots: rawInput, pairs: undefined } : rawInput;

    if (typeof normalizedInput !== 'object' || normalizedInput === null || !('parrots' in normalizedInput)) {
      return {
        parrots: [],
        pairs: [],
        issues: [
          {
            severity: 'error',
            code: 'INVALID_INPUT',
            message: 'Kinship input must be a Parrot array or an object containing a parrots array.',
          },
        ],
      };
    }

    const { parrots: rawParrots, pairs: rawPairs } = normalizedInput as {
      readonly parrots?: unknown;
      readonly pairs?: unknown;
    };

    if (!Array.isArray(rawParrots)) {
      issues.push({
        severity: 'error',
        code: 'INVALID_INPUT',
        message: 'The parrots field must be an array.',
        field: 'parrots',
      });
    }

    if (rawPairs !== undefined && rawPairs !== null && !Array.isArray(rawPairs)) {
      issues.push({
        severity: 'error',
        code: 'INVALID_INPUT',
        message: 'The pairs field must be an array when provided.',
        field: 'pairs',
      });
    }

    const parrotIds = new Set<string>();
    const parrotInput: readonly unknown[] = Array.isArray(rawParrots) ? rawParrots : [];
    let firstMissingParrotIndex = 0;

    while (firstMissingParrotIndex < parrotInput.length && Object.hasOwn(parrotInput, firstMissingParrotIndex)) {
      firstMissingParrotIndex += 1;
    }

    if (firstMissingParrotIndex < parrotInput.length) {
      issues.push({
        severity: 'error',
        code: 'INVALID_PARROT',
        message: `Parrot input at index ${firstMissingParrotIndex} is missing; sparse arrays are not supported.`,
        inputIndex: firstMissingParrotIndex,
        field: 'parrots',
      });
    }

    const parrots = Reflect.apply(
      Array.prototype.reduce,
      firstMissingParrotIndex === parrotInput.length ? parrotInput : [],
      [
        (records: NormalizedParrot[], value: unknown, inputIndex: number) => {
          if (typeof value !== 'object' || value === null) {
            issues.push({
              severity: 'error',
              code: 'INVALID_PARROT',
              message: `Parrot input at index ${inputIndex} must be an object.`,
              inputIndex,
              field: 'parrots',
            });
            return records;
          }

          const record = value as Record<string, unknown>;
          const id = record.id;
          if (
            typeof id !== 'string' ||
            id.length === 0 ||
            (focused && !Kinship.isFocusedIdSizeValid(id)) ||
            id !== id.trim()
          ) {
            issues.push({
              severity: 'error',
              code: 'INVALID_INDIVIDUAL_ID',
              message: `Parrot input at index ${inputIndex} must have a non-empty, trimmed string id.`,
              inputIndex,
              field: 'id',
            });
            return records;
          }

          const isDuplicate = parrotIds.has(id);
          if (isDuplicate) {
            issues.push({
              severity: 'error',
              code: 'DUPLICATE_INDIVIDUAL_ID',
              message: `Parrot id "${id}" appears more than once.`,
              inputIndex,
              field: 'id',
              individualId: id,
            });
          } else {
            parrotIds.add(id);
          }

          const parents = (
            [
              { field: 'fatherId' as const, value: record.fatherId },
              { field: 'motherId' as const, value: record.motherId },
            ] as const
          ).reduce<{
            fatherId?: string;
            motherId?: string;
          }>((normalizedParents, parent) => {
            if (parent.value === undefined || parent.value === null) {
              return normalizedParents;
            }

            if (
              typeof parent.value !== 'string' ||
              parent.value.length === 0 ||
              (focused && !Kinship.isFocusedIdSizeValid(parent.value)) ||
              parent.value !== parent.value.trim()
            ) {
              issues.push({
                severity: 'error',
                code: 'INVALID_PARENT_ID',
                message: `${parent.field} of "${id}" must be a non-empty, trimmed string when provided.`,
                inputIndex,
                field: parent.field,
                individualId: id,
              });
              return normalizedParents;
            }

            if (parent.value === id) {
              issues.push({
                severity: 'error',
                code: 'SELF_PARENT',
                message: `Individual "${id}" cannot be its own parent.`,
                inputIndex,
                field: parent.field,
                individualId: id,
              });
              return normalizedParents;
            }

            normalizedParents[parent.field] = parent.value;
            return normalizedParents;
          }, {});

          if (parents.fatherId && parents.motherId && parents.fatherId === parents.motherId) {
            issues.push({
              severity: 'error',
              code: 'SAME_PARENT',
              message: `Individual "${id}" cannot use the same individual as both father and mother.`,
              inputIndex,
              individualId: id,
              relatedIds: [parents.fatherId],
            });
          }

          const gender = record.gender;
          if (gender !== undefined && gender !== 'male' && gender !== 'female' && gender !== 'unknown') {
            issues.push({
              severity: 'error',
              code: 'INVALID_GENDER',
              message: `Gender of "${id}" must be "male", "female", or "unknown" when provided.`,
              inputIndex,
              field: 'gender',
              individualId: id,
            });
          } else if (!isDuplicate) {
            records.push({
              id,
              ...(parents.fatherId ? { fatherId: parents.fatherId } : {}),
              ...(parents.motherId ? { motherId: parents.motherId } : {}),
              gender: gender ?? 'unknown',
            });
          }
          return records;
        },
        [] as NormalizedParrot[],
      ],
    ) as NormalizedParrot[];

    const pairIds = new Set<string>();
    const pairInput: readonly unknown[] = Array.isArray(rawPairs) ? rawPairs : [];
    let firstMissingPairIndex = 0;

    while (firstMissingPairIndex < pairInput.length && Object.hasOwn(pairInput, firstMissingPairIndex)) {
      firstMissingPairIndex += 1;
    }

    if (firstMissingPairIndex < pairInput.length) {
      issues.push({
        severity: 'error',
        code: 'INVALID_PAIR',
        message: `Pair input at index ${firstMissingPairIndex} is missing; sparse arrays are not supported.`,
        inputIndex: firstMissingPairIndex,
        field: 'pairs',
      });
    }

    const pairs = Reflect.apply(Array.prototype.reduce, firstMissingPairIndex === pairInput.length ? pairInput : [], [
      (records: NormalizedPair[], value: unknown, inputIndex: number) => {
        if (typeof value !== 'object' || value === null) {
          issues.push({
            severity: 'error',
            code: 'INVALID_PAIR',
            message: `Pair input at index ${inputIndex} must be an object.`,
            inputIndex,
            field: 'pairs',
          });
          return records;
        }

        const record = value as Record<string, unknown>;
        const id = record.id;
        if (typeof id !== 'string' || id.length === 0 || id !== id.trim()) {
          issues.push({
            severity: 'error',
            code: 'INVALID_PAIR_ID',
            message: `Pair input at index ${inputIndex} must have a non-empty, trimmed string id.`,
            inputIndex,
            field: 'id',
          });
          return records;
        }

        const isDuplicate = pairIds.has(id);
        if (isDuplicate) {
          issues.push({
            severity: 'error',
            code: 'DUPLICATE_PAIR_ID',
            message: `Pair id "${id}" appears more than once.`,
            inputIndex,
            field: 'id',
            pairId: id,
          });
        } else {
          pairIds.add(id);
        }

        const endpoints = (
          [
            { field: 'maleId' as const, value: record.maleId },
            { field: 'femaleId' as const, value: record.femaleId },
          ] as const
        ).reduce<{
          maleId?: string;
          femaleId?: string;
        }>((normalizedEndpoints, endpoint) => {
          if (
            typeof endpoint.value !== 'string' ||
            endpoint.value.length === 0 ||
            endpoint.value !== endpoint.value.trim()
          ) {
            issues.push({
              severity: 'error',
              code: 'INVALID_PAIR_ENDPOINT_ID',
              message: `${endpoint.field} of Pair "${id}" must be a non-empty, trimmed string.`,
              inputIndex,
              field: endpoint.field,
              pairId: id,
            });
            return normalizedEndpoints;
          }

          normalizedEndpoints[endpoint.field] = endpoint.value;
          return normalizedEndpoints;
        }, {});

        if (endpoints.maleId && endpoints.femaleId && endpoints.maleId === endpoints.femaleId) {
          issues.push({
            severity: 'error',
            code: 'SELF_PAIR',
            message: `Pair "${id}" cannot connect an individual to itself.`,
            inputIndex,
            pairId: id,
            relatedIds: [endpoints.maleId],
          });
        }

        if (!isDuplicate && endpoints.maleId && endpoints.femaleId) {
          records.push({
            id,
            maleId: endpoints.maleId,
            femaleId: endpoints.femaleId,
          });
        }
        return records;
      },
      [] as NormalizedPair[],
    ]) as NormalizedPair[];

    parrots.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    pairs.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));

    return { parrots, pairs, issues };
  }

  private orderLineageDepths(
    individualIds: readonly string[],
    parentsByChildId: ReadonlyMap<string, readonly string[]>,
    childrenByParentId: ReadonlyMap<string, readonly string[]>,
  ): LineageOrder {
    const remainingParentCount = individualIds.reduce<Map<string, number>>((counts, individualId) => {
      counts.set(individualId, parentsByChildId.get(individualId)?.length ?? 0);
      return counts;
    }, new Map());
    const lineageDepthByIndividualId = individualIds.reduce<Map<string, number>>((depths, individualId) => {
      depths.set(individualId, 0);
      return depths;
    }, new Map());
    const queue = individualIds.filter((individualId) => remainingParentCount.get(individualId) === 0);
    let queueIndex = 0;
    let processedCount = 0;

    while (queueIndex < queue.length) {
      const parentId = queue[queueIndex]!;
      queueIndex += 1;
      processedCount += 1;

      childrenByParentId.get(parentId)?.forEach((childId) => {
        lineageDepthByIndividualId.set(
          childId,
          Math.max(lineageDepthByIndividualId.get(childId) ?? 0, (lineageDepthByIndividualId.get(parentId) ?? 0) + 1),
        );

        const nextParentCount = (remainingParentCount.get(childId) ?? 0) - 1;
        remainingParentCount.set(childId, nextParentCount);
        if (nextParentCount === 0) queue.push(childId);
      });
    }

    if (processedCount === individualIds.length) {
      return { lineageDepthByIndividualId, cycles: [] };
    }

    const cycleCandidateIds = individualIds.filter((individualId) => (remainingParentCount.get(individualId) ?? 0) > 0);
    const cycleCandidateIdSet = new Set(cycleCandidateIds);
    const visitedIndividualIds = new Set<string>();
    const finishOrder: string[] = [];

    cycleCandidateIds.forEach((candidateId) => {
      if (visitedIndividualIds.has(candidateId)) return;

      const stack: Array<{
        readonly individualId: string;
        readonly parentIds: readonly string[];
        parentIndex: number;
      }> = [
        {
          individualId: candidateId,
          parentIds: [...(parentsByChildId.get(candidateId) ?? [])]
            .filter((parentId) => cycleCandidateIdSet.has(parentId))
            .sort(),
          parentIndex: 0,
        },
      ];
      visitedIndividualIds.add(candidateId);

      while (stack.length > 0) {
        const frame = stack[stack.length - 1]!;

        if (frame.parentIndex >= frame.parentIds.length) {
          finishOrder.push(frame.individualId);
          stack.pop();
          continue;
        }

        const parentId = frame.parentIds[frame.parentIndex]!;
        frame.parentIndex += 1;
        if (visitedIndividualIds.has(parentId)) continue;

        visitedIndividualIds.add(parentId);
        stack.push({
          individualId: parentId,
          parentIds: [...(parentsByChildId.get(parentId) ?? [])]
            .filter((nextParentId) => cycleCandidateIdSet.has(nextParentId))
            .sort(),
          parentIndex: 0,
        });
      }
    });

    const assignedIndividualIds = new Set<string>();
    const cyclicComponents: string[][] = [];
    let finishIndex = finishOrder.length - 1;

    while (finishIndex >= 0) {
      const candidateId = finishOrder[finishIndex]!;
      finishIndex -= 1;
      if (assignedIndividualIds.has(candidateId)) continue;

      const componentIds: string[] = [];
      const stack = [candidateId];
      assignedIndividualIds.add(candidateId);

      while (stack.length > 0) {
        const individualId = stack.pop()!;
        componentIds.push(individualId);

        [...(childrenByParentId.get(individualId) ?? [])]
          .filter((childId) => cycleCandidateIdSet.has(childId))
          .sort()
          .reverse()
          .forEach((childId) => {
            if (assignedIndividualIds.has(childId)) return;
            assignedIndividualIds.add(childId);
            stack.push(childId);
          });
      }

      componentIds.sort();
      if (
        componentIds.length > 1 ||
        (componentIds[0] !== undefined && parentsByChildId.get(componentIds[0])?.includes(componentIds[0]))
      ) {
        cyclicComponents.push(componentIds);
      }
    }

    const cycles = cyclicComponents
      .sort((left, right) => (left[0]! < right[0]! ? -1 : left[0]! > right[0]! ? 1 : 0))
      .map((componentIds) => {
        const componentIdSet = new Set(componentIds);
        const firstPathIndexByIndividualId = new Map<string, number>();
        const pathToCycle: string[] = [];
        let individualId = componentIds[0]!;

        while (!firstPathIndexByIndividualId.has(individualId)) {
          firstPathIndexByIndividualId.set(individualId, pathToCycle.length);
          pathToCycle.push(individualId);
          individualId = [...(parentsByChildId.get(individualId) ?? [])]
            .filter((parentId) => componentIdSet.has(parentId))
            .sort()[0]!;
        }

        return {
          individualIds: componentIds,
          path: [...pathToCycle.slice(firstPathIndexByIndividualId.get(individualId)!), individualId],
        };
      });

    return { lineageDepthByIndividualId, cycles };
  }

  private assignComponents(
    nodes: readonly KinshipGraphNode[],
    edges: readonly KinshipGraphEdge[],
  ): ComponentAssignment {
    const nodeIndexById = nodes.reduce<Map<GraphNodeId, number>>((index, node, nodeIndex) => {
      index.set(node.id, nodeIndex);
      return index;
    }, new Map());
    const parentIndexes = new Int32Array(nodes.length);
    const componentSizes = new Uint32Array(nodes.length);
    const hasBiologicalParent = new Uint8Array(nodes.length);

    parentIndexes.forEach((_, nodeIndex) => {
      parentIndexes[nodeIndex] = nodeIndex;
      componentSizes[nodeIndex] = 1;
    });

    edges.forEach((edge) => {
      const sourceIndex = nodeIndexById.get(edge.sourceNodeId)!;
      const targetIndex = nodeIndexById.get(edge.targetNodeId)!;
      let sourceRootIndex = sourceIndex;
      let targetRootIndex = targetIndex;

      while (parentIndexes[sourceRootIndex] !== sourceRootIndex) {
        parentIndexes[sourceRootIndex] = parentIndexes[parentIndexes[sourceRootIndex]!]!;
        sourceRootIndex = parentIndexes[sourceRootIndex]!;
      }
      while (parentIndexes[targetRootIndex] !== targetRootIndex) {
        parentIndexes[targetRootIndex] = parentIndexes[parentIndexes[targetRootIndex]!]!;
        targetRootIndex = parentIndexes[targetRootIndex]!;
      }

      if (sourceRootIndex !== targetRootIndex) {
        const sourceSize = componentSizes[sourceRootIndex]!;
        const targetSize = componentSizes[targetRootIndex]!;
        const shouldAttachSource =
          sourceSize < targetSize || (sourceSize === targetSize && sourceRootIndex > targetRootIndex);
        const childRootIndex = shouldAttachSource ? sourceRootIndex : targetRootIndex;
        const parentRootIndex = shouldAttachSource ? targetRootIndex : sourceRootIndex;
        parentIndexes[childRootIndex] = parentRootIndex;
        componentSizes[parentRootIndex] = sourceSize + targetSize;
      }

      if (edge.kind === 'child') {
        hasBiologicalParent[targetIndex] = 1;
      }
    });

    const componentsByRootIndex = nodes.reduce<
      Map<
        number,
        {
          readonly nodeIds: GraphNodeId[];
          readonly rootNodeIds: GraphNodeId[];
          minimumLineageDepth: number;
          maximumLineageDepth: number;
        }
      >
    >((components, node, nodeIndex) => {
      let rootIndex = nodeIndex;
      while (parentIndexes[rootIndex] !== rootIndex) {
        parentIndexes[rootIndex] = parentIndexes[parentIndexes[rootIndex]!]!;
        rootIndex = parentIndexes[rootIndex]!;
      }

      const component = components.get(rootIndex) ?? {
        nodeIds: [],
        rootNodeIds: [],
        minimumLineageDepth: Number.POSITIVE_INFINITY,
        maximumLineageDepth: Number.NEGATIVE_INFINITY,
      };
      component.nodeIds.push(node.id);
      if (node.kind === 'individual' && hasBiologicalParent[nodeIndex] === 0) {
        component.rootNodeIds.push(node.id);
      }
      component.minimumLineageDepth = Math.min(component.minimumLineageDepth, node.lineageDepth);
      component.maximumLineageDepth = Math.max(component.maximumLineageDepth, node.lineageDepth);
      components.set(rootIndex, component);
      return components;
    }, new Map());

    const components = [...componentsByRootIndex.values()]
      .map<KinshipComponent>((component) => {
        component.nodeIds.sort();
        component.rootNodeIds.sort();
        return {
          id: `component:${JSON.stringify(component.nodeIds[0])}`,
          nodeIds: component.nodeIds,
          rootNodeIds: component.rootNodeIds,
          minLineageDepth: component.minimumLineageDepth,
          maxLineageDepth: component.maximumLineageDepth,
        };
      })
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));

    return { components };
  }
}
