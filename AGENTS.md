# AGENTS.md

**Adding activity logging to a service? Follow [docs/INTEGRATE.md](docs/INTEGRATE.md).** For HRIS, also apply [docs/HRIS.md](docs/HRIS.md).

The rest is for work on this library.

- CommonJS, no build step, no runtime dependencies, Node 18 or later, Express 4 and 5.
- Events use the field names of the Go library [pkg-nuha-log](https://github.com/aprp19/pkg-nuha-log), except `logs` and `logs_dropped`, which only this package sends. Do not add other fields here alone.
- Logging must never delay, change or break a response.
- Tests: `npm test`. Also run them on Node 18 (`npx -y node@18 --test`) before a release, and check the types with `npx -p typescript tsc --noEmit --strict index.d.ts`.
- Release: raise the version in `package.json` and in the install lines of `README.md` and `docs/`, then push `main` and a `vX.Y.Z` tag.
- This repository is public: no internal addresses, secrets or security notes about consumer apps.
