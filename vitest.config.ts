import { createConfig } from "../vitest.config.base";

export default createConfig({
	alias: {
		"@earendil-works/pi-coding-agent": true,
		"@earendil-works/pi-tui": true,
	},
	test: {
		fileParallelism: false,
		coverage: {
			exclude: [
				"lib/types.ts",
				"vitest.config.ts",
				"tests/setup.ts",
				"**/node_modules/**",
				"**/*.test.ts",
			],
		},
	},
});
