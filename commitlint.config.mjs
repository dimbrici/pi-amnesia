// Conventional Commits: https://www.conventionalcommits.org
// release-please derives versions and the changelog from these types.
export default {
	extends: ["@commitlint/config-conventional"],
	rules: {
		"body-max-line-length": [1, "always", 100],
	},
};
