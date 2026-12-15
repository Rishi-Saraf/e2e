// Project files load the built runner. Use the same app lifecycle and test registries.
const builtExploreModule = '../../dist/explore/index.js';
export const { explore: builtExplore } = (await import(builtExploreModule)) as typeof import('../../src/explore/index.ts');
