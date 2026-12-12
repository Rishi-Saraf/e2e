import github from '@changesets/changelog-github';

/** Formats a changeset release line using `@changesets/changelog-github`. */
const getReleaseLine = github.getReleaseLine;

/**
 * Formats internal dependency bumps without repeating the dependency's commit
 * hashes, which are already linked in the dependency's own changelog.
 */
const getDependencyReleaseLine = async (_changesets, dependenciesUpdated) => {
  if (dependenciesUpdated.length === 0) return '';
  return [
    '\n\n- Updated dependencies:',
    ...dependenciesUpdated.map((dependency) => `  - ${dependency.name}@${dependency.newVersion}`),
  ].join('\n');
};

export default { getReleaseLine, getDependencyReleaseLine };
