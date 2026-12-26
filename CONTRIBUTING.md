# Contributing

Use Node 24.12 or newer. Run `npm ci`, `npm run check`, `npm test` and `npm pack` before submitting a patch. Keep the runtime dependency-free. Add a regression case for new access boundaries and error paths. Never include actual owner data, API keys, or service logs.

To contribute a community bot, start with `nativebot init`, add a synthetic example and export into a clean directory. Review every file, run `nativebot preview <folder>`, then open a pull request under `examples/` or share your own repository URL pinned to a commit. The CLI accepts any compatible public GitHub template without a registry. Contributions are under MIT.

Report vulnerabilities privately to the repository owner through GitHub private vulnerability reporting where enabled, otherwise contact the maintainer privately before disclosing details. Include the affected version and a minimal synthetic reproduction.
