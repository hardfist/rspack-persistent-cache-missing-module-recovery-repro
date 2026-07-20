# Rspack persistent-cache missing-module recovery repro

This is a JavaScript/Node repro using the latest published `@rspack/core`
version at the time of writing (`2.1.4`). It exercises Rspack through its
public compiler API; it does not build or call Rspack's Rust crates directly.

```sh
pnpm install
pnpm repro
```

The script first creates a real filesystem persistent cache for an entry module
that imports `src/dep.js`. It then removes only the `src/dep.js` module record
from `occasion_make_module_graph/0.pack` and recomputes the pack integrity hash
so the storage layer accepts the intentionally incomplete cache. A fresh Node
process then starts Rspack against that cache.

On `@rspack/core@2.1.4`, the child process aborts while replaying a connection
to the missing module, with a panic containing:

```text
ModuleGraphModule with identifier ... not found
```

The parent process recognizes that panic and exits 0 with `BUG REPRODUCED`.
Expected behavior is for an incomplete module-graph cache to be invalidated and
rebuilt (or otherwise reported as a recoverable cache miss), not to abort the
Node process.
