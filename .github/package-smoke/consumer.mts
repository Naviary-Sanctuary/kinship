import {
  Kinship,
  type BuildKinshipResult,
  type KinshipGraph,
  type KinshipInput,
  type KinshipParrotInput,
} from '@naviary-sanctuary/kinship';

interface ConsumerParrot extends KinshipParrotInput {
  readonly name: string;
}

const input: KinshipInput<ConsumerParrot> = {
  parrots: [
    { id: 'parent', name: 'Parent' },
    { id: 'child', fatherId: 'parent', name: 'Child' },
  ],
};

export const engine: Kinship = new Kinship(input);
export const result: BuildKinshipResult = engine.build();
export const graph: KinshipGraph | undefined = result.ok ? result.graph : undefined;
if (!graph || graph.nodes.length !== 3) throw new Error('Unexpected build result.');

export const focused = await Kinship.focus(
  {
    getByIds: (ids) => input.parrots.filter((parrot) => ids.includes(parrot.id)),
    getChildren: () => [],
  },
  { id: 'child', depth: 0, maxResultBytes: 2048, timeoutMs: 1000, signal: new AbortController().signal },
);
if (!focused.ok) throw new Error('Focused package smoke failed.');
const boundaryId: string | undefined = focused.scope.boundaryParents[0]?.parentId;
if (focused.graph.nodes.length !== 1 || boundaryId !== 'parent') throw new Error('Unexpected focus result.');
