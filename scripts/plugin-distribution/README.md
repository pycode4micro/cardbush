# Portable plugin distribution and read-only gateway

This directory contains reusable distribution infrastructure. Business plugins,
their service handlers, tool descriptions, deployment guides and domain tests
belong in [cardbush-plugins](https://github.com/pycode4micro/cardbush-plugins).
Build plans point to an explicit source directory in that repository; neither
repository requires a particular sibling checkout or developer profile path.

## Local installation

For a runnable plugin on this host, `install_plugin` can copy the source
folder or ZIP directly. Managed Python installs static project dependencies
or plain `requirements.txt` into a virtual environment per plugin. Managed
Node installs production entries from an npm v2/v3 lockfile into the plugin's
own `node_modules`. A single plugin's services share its environment.
Select the exact `[project.optional-dependencies]` groups in the manifest's
`extensions.com.cardbush.dependencies.python.extras` array for both local
and portable builds. Declare external prerequisites in the sibling `external`
array with a name, optional capability and required flag. These entries are
informational. Discovery does not verify external resources or business calls.
The install receipt lists up to 12 direct package versions and 12 tools per service. Specify
`mirrors.python` or `mirrors.node` for one install when needed. Keep the
interpreter versions listed under `protected_versions` by
`list_managed_runtimes`. Check the installation receipt for each enabled
MCP service's discovery status before using it. For offline distribution
or a self-contained runtime, build a portable package.

## Build and verify

For a Windows source folder with a root Agent Plugins 1.0 manifest and one
stdio server, use the builder shipped with the product manual. Run it with
Python 3.12 or newer. Select the appropriate CardBush-managed Python or Node
runtime first. The builder reads its active version without changing it.

```powershell
python -IB assets/skills/cardbush-docs/scripts/pack-plugin C:/sources/example --output C:/private-build/plugins
node scripts/plugin-distribution/verify_plugins.mjs C:/private-build/plugins
node scripts/plugin-distribution/verify_host.mjs C:/private-build/plugins
```

Use a fresh output location outside the source tree. The builder publishes
one folder per plugin ID only after a successful build. Import that folder
directly through the usual local installer. Large runtimes may exceed the
ZIP importer limits. Source installs remain available for development.
Verification starts plugin code, so run it only on reviewed plugins.

- Use a root-relative script and a `python`, `python3` or `node` command in
  `mcp.json`. The distribution uses a relative reference to its own runtime.
- Python installs named wheels from static `[project].dependencies` or,
  if absent, `requirements.txt` into a new private site-packages tree.
  Direct references, pip directives and builds from source are unsupported.
- Node requires prebuilt JavaScript and an npm v2 or v3 lockfile for production
  dependencies. It uses the selected Node distribution's npm, omits development
  dependencies and disables install scripts. Workspaces, local dependencies,
  Git URLs and packages needing install hooks require a separate build.
- Downloads need network access. Review the staged files for business-specific
  secrets before sharing. Store secrets in host connections outside the package.
  External tools and services, including browser binaries, require separate checks.

### Restricted networks

Pass `--mirror <url>` for a single build. Supply the PyPI simple index URL for
Python or an npm registry base for Node. Without this flag the builder reads
`PIP_INDEX_URL` or `NPM_CONFIG_REGISTRY` from its process, then defaults to the
official source. It accepts HTTPS and loopback HTTP URLs without login details,
queries or fragments. Proxy variables are forwarded to the installer only.
Choose a trusted mirror. A failed download never selects another registry.
For npm the temporary lock redirects canonical npmjs tarballs and retains
their integrity hashes. Conflicting custom hosts require a reviewed lockfile.
The original lock and global package-manager settings stay untouched.

The command reports JSON with `status`, source host and selection method.
Dependency failures report the stage, diagnostic and hint on stderr. A
successful build still requires separate installation and an MCP check.

## Explicit build plans

Copy `example.plan.json` to a private build directory and fill in the source,
launcher, runtime and output locations. `build_plugins.py` copies sanitized
source and an explicit dependency closure. Stdlib-only Python clients use an
empty `requirements` list. Python build tooling itself requires `packaging`.

```powershell
python scripts/plugin-distribution/build_plugins.py C:/private-build/plan.json
node scripts/plugin-distribution/verify_plugins.mjs C:/private-build/plugins
node scripts/plugin-distribution/verify_host.mjs C:/private-build/plugins
node scripts/plugin-distribution/package_installer.mjs C:/private-build/plugins C:/private-build/plugins.exe
```

`verify_host.mjs` requires a built CardBush product host. The installer requires
both validation receipts, refuses to merge existing plugin directories, and
uses per-user installation. Keep build plans, runtimes, EXEs and credentials
outside tracked source. A source plugin must carry its own working MCP entry;
the packager replaces that manifest with its EXE entry for a portable build.

## Read-only HTTP gateway

`lan_gateway.py` provides bounded HTTP transport, client network restrictions,
per-route tokens and an explicit read-only tool allowlist. Administrators choose
audited handler modules supplied by the plugin repository:

- A module declares `TOOLS`, including `annotations.readOnlyHint: true`.
- A module exports `handle(request)`, or `create_handler(settings)` to construct
  a handler from administrator-owned route settings.
- A route declares `path`, `module`, `token`, `allowed_tools` and optional
  `settings`. Tool arguments cannot change these settings or the allowlist.
- Listening defaults to loopback. LAN binding additionally requires
  `lan_enabled: true` and an explicit `allowed_clients` network list.

`lan_client.py` is the reusable stdio-to-HTTP client template. It reads the
plugin's `lan-tools.json` and a separate private connection file. A distributed
plugin must include its runtime transport; it must not depend on this checkout
being present on the end user's computer.

## Tests

```powershell
python -m unittest discover -s scripts/plugin-distribution -p "test_*.py" -v
```

To test real builds on Windows, build the product host, select managed Python
3.12+ and Node runtimes and run `node --test scripts/plugin-distribution/test_managed_build.mjs`.
It serves test wheels and tarballs from isolated loopback mirrors, installs both plugins into temporary
directories, moves their build inputs away and calls each installed MCP server.

The suite exercises only generic packaging, manifest, authentication and handler
factory contracts. Each business plugin maintains its domain tests and an
explicit integration test against this gateway in its own repository.
