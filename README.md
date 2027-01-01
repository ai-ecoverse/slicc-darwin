# slicc-darwin

![The evolution of Sliccy in five steps, from a melted puddle to a felt ice-cream cone](https://raw.githubusercontent.com/ai-ecoverse/slicc-darwin/main/docs/hero.webp)

`@ai-ecoverse/slicc-darwin` runs macOS arm64 programs from seven's shell. It is one of SLICC's optional runtimes: nothing of it ships with seven, and it installs from **Install / Update → Optional packages → macOS** (or `pnpm add -g @ai-ecoverse/slicc-darwin`). Once it's installed, `./curl-macos --version` in seven's bash runs an unmodified macOS curl in a Darwin VM in the browser.

The VM is [kido](https://kido.sh)'s AArch64 VMM ([kido-sh/kido-wasm](https://github.com/kido-sh/kido-wasm)), compiled to wasm, booting XNU and KidoDarwin 26.5 (`Darwin 25.5.0 arm64`). It compiles the guest's busy code to wasm while it runs, but it is still slow (a process spawn costs about 0.3 s), and it can't run Apple's own arm64e binaries, x86_64 programs or GUI apps. It's for the odd macOS-only command-line tool, not for work that a Linux or wasm tool can do.

The design and the measurements come from slicc-bios's `spike/polyglot-darwin` ("The Darwin box (polyglot demo)") and `spike/kido`. The shared parts (the launcher's framed protocol, the facade server, sniffing and the missing-runtime messages) are [`@ai-ecoverse/slicc-runtime`](https://github.com/ai-ecoverse/slicc-runtime)'s, and the contract is [Contract v0](https://github.com/ai-ecoverse/slicc-bios/issues/1970).

## What's in the package

| Path | What |
|---|---|
| `dist/darwin.mjs` | the `darwin` and `darwin-binfmt` JS commands (the launcher), bundled from `src/launcher.mjs` |
| `dist/page.mjs` | the page module (`slicc.runtime.page`), bundled from `src/page/` |
| `dist/kido-worker.js` | the worker that runs kido's wasm, from `src/page/kido-worker.js` |

It ships no binaries. The engine, the guest and the guest's helpers are three homescoop packages it depends on, at exact versions, which the page reads through `host.files()`:

| Package | What the page reads |
|---|---|
| `@ai-ecoverse/wasm-kido` | kido-wasm built from its Rust source: the wasm that `slicc.kido.wasm` names (`lib/kido_wasm_entry.wasm`; `kido_wasm_entry.wasm` at the package root without it), and `slicc.kido.commit` |
| `@ai-ecoverse/kido-darwin` | the Darwin guest, repackaged from the OCI image `ghcr.io/kido-sh/darwin`, in the folder `slicc.kido.assets` names (`share/darwin`; the package root without it): `manifest.json` (`coldBoot.kernelPath`, `initrdPath`, `initrdGzip`, `bootArgs`, `ramMib`, `prompt`, and `guest.setup`), `disk.manifest.json`, `kernel`, `initrd.cpio.gz` and `chunks/<n>.bin`; no snapshot |
| `@ai-ecoverse/kido-guest-agent` | `guest/agent.c` and `guest/gss.c` of this repo at a pinned commit, built for arm64 macOS 11: `slicc.darwin.agent` names the agent (`bin/slicc-darwin-agent`), and `slicc.darwin.frameworks` the files to install in the guest, each `{ file, path }` (`GSS`: `lib/GSS` at `/System/Library/Frameworks/GSS.framework/Versions/A/GSS`) |

A package that's missing fails the first run with `<package> isn't installed. Reinstall macOS: Install / Update → Optional packages → macOS, or: pnpm add -g @ai-ecoverse/slicc-darwin`.

```jsonc
"slicc": {
  "commands": {
    "darwin": { "abi": "js", "module": "dist/darwin.mjs" },
    "darwin-binfmt": { "abi": "js", "module": "dist/darwin.mjs", "args": ["--binfmt"] }
  },
  "binfmt": {
    "macho-arm64": { "magic": "cffaedfe0c000001", "mask": "ffffffffffffffff", "offset": 0, "command": "darwin-binfmt", "preserveArgv0": true },
    "macho-fat": { "magic": "cafebabe00000000", "mask": "ffffffffffffffe0", "offset": 0, "command": "darwin-binfmt", "preserveArgv0": true }
  },
  "runtime": { "id": "darwin", "label": "macOS", "page": "./dist/page.mjs", "facade": { "name": "darwin", "port": 7403 } }
}
```

## Running a program

- **By path:** slicc-kernel's binfmt rules send a thin 64-bit arm64 Mach-O (`cf fa ed fe 0c 00 00 01`) and a universal one (`ca fe ba be`, with fewer than 32 architectures, so Java class files don't match) to `darwin-binfmt <file> <argv0> args…`. `macho-arm64` also matches arm64e, whose CPU type is the same; the launcher tells them apart by the subtype.
- **Explicitly:** `darwin <program> [args…]`. A path is resolved against the working directory; a bare name (`darwin uname -sm`) is run by the guest's `/usr/bin/env` from its own `PATH` (`/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`).
- **What runs:** arm64 programs, and universal ones with an arm64 slice. Anything else exits 126 before the VM starts, with slicc-runtime's `explain()` message, for example:

  ```
  ./ls: a macOS program (Mach-O 64-bit arm64e). Seven can't run it: arm64e is Apple's own ABI, which only Apple's system binaries use.
  ```

  x86_64 and other Mach-Os get `seven runs arm64 macOS programs only`, and a file that isn't a macOS program `darwin: ./x: not a macOS program`. The page checks again when it reads the file, so a file changed in between is refused the same way. A `#!` script given to `darwin` by path runs in the guest, with the guest's interpreter.
- **stdio:** always pipes (there's no pty in the guest): stdin streams in, stdout and stderr stream out separately, with slicc-runtime's credit on both sides. `-K -`-style programs that read stdin to its end work.
- **Exit:** the program's exit code; a program killed by a signal ends the launcher with the same signal (128 + n). SIGINT, SIGTERM, SIGHUP, SIGQUIT, SIGUSR1 and SIGUSR2 are forwarded as Darwin signal numbers, and the number that comes back is Linux's. A launcher that goes away hangs up the program (SIGHUP).
- **Files:** the guest has no file sharing. The launcher reads the program, as the user who runs it, and hands it to the page. It is uploaded once per VM (per snapshot) and destination to `/var/slicc/cache/<sha256>/<name>` and run from there, so the same bytes under another name get a second upload; the working directory is created in the guest under the same path as in seven, so relative output files stay in the guest.
- **Environment:** the guest gets `PATH`, `HOME=/var/root`, `TMPDIR=/tmp/`, `SLICC_DARWIN=1` and seven's `TERM`, `LANG`, `LC_ALL`, `TZ`, `USER`, `LOGNAME`, `NO_COLOR` and `COLUMNS`; nothing else of seven's environment.

## The box (page module)

`activate(host)` (`src/page/index.mjs`) builds the box and hands its `run` and `stop` to slicc-runtime's `activateRuntime`, which serves the `darwin` facade. The box boots lazily, on the first run.

### Boot, and the warm snapshot

- **Cold, the first time:** the worker cold-boots XNU from `kido-darwin`'s kernel and initrd (`bootArgs`, `ramMib` and the disk from its manifests), with disk chunks fetched on demand by synchronous XHR, and waits for the manifest's `coldBoot.prompt` (`# ` by default), the single-user shell's. In single-user mode launchd loads no daemons, so the box brings the network up itself on the serial console with the manifest's `guest.setup` commands, joined with `&&`. Without them it runs its own: `sysctl -w net.inet.tcp.randomize_ports=1`, `netsetup en0 10.0.2.15 255.255.255.0 10.0.2.2 10.0.2.3` (kido-wasm's guest, gateway and DNS addresses) and `launchctl load` of `com.apple.notifyd` and `com.apple.mDNSResponder`, which every name lookup goes through. Then it starts the agent (below), installs the guest agent package's frameworks (the GSS stub), and saves a snapshot. On an M-series Mac the first program runs after about 10 s, or 40 s without compiled code (below).
- **The snapshot:** the whole VM, lz4, about 58 MB, saved in 0.5 s to OPFS at `var/cache/slicc-darwin/warm.kwsn` (so `/var/cache/slicc-darwin/` in seven, a folder of root's with mode 0700), with `warm.json` beside it: a key, the destinations already uploaded and the agent's pid. The key is the SHA-256 of the agent and of each framework plus the `name@version` (and `slicc.kido.commit`) of `wasm-kido`, `kido-darwin` and `kido-guest-agent`, since kido's snapshot format is tied to its wasm build. A snapshot is saved again after a run that uploaded a new program, once no run is active, so the next boot already has it. With the 10 MB static curl uploaded it is about 107 MB. An update of this package that brings a new kido makes the old snapshot useless: the first start after it is a cold one.
- **Warm, after that:** the worker restores the snapshot (about 0.25 s) and the box kills the snapshot's agent and starts a new one (about 1 s). A snapshot whose key doesn't match is ignored; one that fails to restore or whose agent doesn't start is deleted, and the box boots cold.
- **Random numbers:** the guest gets fresh random numbers after each start. If that fails after a restore, the box boots cold; if it fails then too, no program runs.
- **The clock:** from the end of the cold boot on, and after a restore, the guest's clock follows the page's; the box sets the date both times. During the cold boot the guest skips its own waiting, which makes the boot faster.
- **Compiled code:** the worker has kido compile the guest's busy code to wasm (`src/page/jit.mjs`). If the browser has no room for it or refuses a module, the guest goes on interpreted. In Safari and other WebKit browsers it is off, because it takes more than twice the memory there. In Chrome it costs about 250 MB more. **If a program gives a wrong result, try it without compiled code:** reload the page and start the first macOS program with `SLICC_DARWIN_JIT=0`, for example `SLICC_DARWIN_JIT=0 ./curl-macos --version`. That counts until the next reload. `SLICC_DARWIN_JIT=1` turns it on where it is off.
- `rm -r /var/cache/slicc-darwin` forces the next boot to be cold.

### The guest agent

kido-wasm has no vsock and no second console, so the channel is the guest's own TCP, which the VMM hands the page as Wisp streams; the worker passes every guest connection to the page (`net-open`, `net-data`, `net-end`, `net-close`, `net-refuse`).

- **Bootstrap:** one serial command, `netcat boot.slicc-darwin.invalid 1 > /var/slicc/slicc-darwin-agent.part`, retried for up to 30 s while mdnsd starts. The page answers that connection with the agent's bytes, and the box checks the size.
- **Connections:** the agent daemonizes and connects back to `agent-<token>.slicc-darwin.invalid:2`, says `READY <pid>` and keeps one spare connection open at all times. Each upload and each run takes one connection and ends it.
- **Enrollment:** `<token>` is 32 random hex digits, new for every agent the box starts, cold or after a restore. It's given to the agent on its serial command line, and only a connection to that exact name is taken as an agent link. Any other `*.slicc-darwin.invalid` name, the token of an earlier agent included, is refused, so a guest program can't receive a run's `HELLO`, stdin or uploads by connecting first. The token is in the agent's command line, which `ps` shows to any process in the guest. The guest is single-user root, so a program that goes looking for it can read it, as it can read everything else in the guest; nothing crosses back to seven but its own run's output.
- **Frames:** slicc-runtime's framing (a type byte and a 32-bit big-endian length), with the agent's own types:

  | Type | Direction | Payload |
  |---|---|---|
  | `HELLO` 1 | page → agent | NUL-terminated: cwd, file, argc, argv…, envc, `NAME=value`… |
  | `STDIN` 2, `EOF` 3 | page → agent | bytes, nothing |
  | `SIGNAL` 5 | page → agent | a Darwin signal number, as text |
  | `STARTED` 16 | agent → page | the program's pid |
  | `STDOUT` 17, `STDERR` 18 | agent → page | bytes |
  | `EXITED` 19 | agent → page | `code <n>` or `signal <n>` |
  | `FAILED` 20 | agent → page | an error message |
  | `FILE_BEGIN` 32 | page → agent | NUL-terminated: path, octal mode |
  | `FILE_DATA` 33, `FILE_END` 34 | page → agent | bytes, nothing |
  | `FILED` 35, `FILE_ACK` 36 | agent → page | the path; the bytes written, as text |
  | `READY` 48 | agent → page | the agent's pid |

- **Uploads** go in 32 KiB chunks with at most 64 KiB unacknowledged; without the window a 10 MB upload took about 200 s instead of 6 s. The agent writes `<path>.<pid>.part`, then `chmod` and `rename`.
- **Runs:** the agent forks the program with three pipes, in the working directory (created if missing), with exactly the given environment. A program that can't be executed exits 127 (`ENOENT`) or 126, with `<argv0>: <error>` on stderr. A session that closes early sends the program SIGHUP.

### The network

Every guest TCP connection that isn't the agent's goes to `host.network.dial(host, port)`, the CONNECT tunnel into slicc-kernel's proxy, with the host name the guest asked for (the VMM's synthetic DNS gives every name an address and Wisp carries the name). So `curl http://registry.npmjs.org/…` in the guest goes out through seven's network, where bios upgrades guest HTTP to https. The guest's own TLS ends in the guest, with KidoDarwin's trust store. Connections to `10.0.2.2` and to other `*.slicc-darwin.invalid` names are refused, and a refused dial closes the guest's connection with Wisp reason `0x42`.

### GSS.framework

KidoDarwin lacks `GSS.framework`, which [stunnel/static-curl](https://github.com/stunnel/static-curl)'s `curl-macos-arm64` links. `guest/gss.c` is a stub whose every call fails (`GSS_S_FAILURE`), which the box installs at `/System/Library/Frameworks/GSS.framework/Versions/A/GSS`, so curl loads and runs without Kerberos.

## The guest sources

`guest/agent.c` and `guest/gss.c` are the canonical source of the agent and the stub, and this README's frame table is their protocol: a change to either side changes both, and homescoop's `kido-guest-agent` recipe moves to the new commit. homescoop builds what ships (with `zig cc` and `ld64.lld`, against zig's `libSystem.tbd`), under its provenance rules.

`npm run guest` (`guest/build.sh`) builds both with Xcode's clang for `arm64`, macOS 11, then strips and ad-hoc signs them into the gitignored `guest/bin/` with a `SHA256SUMS`. It needs macOS and Xcode's command-line tools. CI's `guest` job does that on a macOS runner and runs the agent natively against the protocol (`test/integration/agent.test.mjs`). Nothing of that build ships, and no binary is committed.

## Develop

```sh
npm install
npm run guest
npm run lint
npm test
```

- `npm run bundle` writes `dist/` with slicc-runtime's bundler; `npm pack` and `npm test` run it first.
- `test/integration/launcher.test.mjs` runs the launcher in a Node slicc-kernel with the package installed as a runtime and a fake box behind the facade: stdin, stdout, stderr, exit codes, signals, refusals, and dispatch by path through the `macho-arm64` and `macho-fat` binfmt rules.
- `test/integration/agent.test.mjs` runs the guest agent natively on macOS arm64 against a Node TCP server (skipped elsewhere).
- `test/integration/box.test.mjs` boots the real Darwin VM in Chrome (about 100 s) from the installed `wasm-kido`, `kido-darwin` and `kido-guest-agent`: a cold boot that saves its own snapshot, the guest's clock, ten process starts, exit codes, a signal, stdin, refusals, an impostor in the guest that dials agent names without this boot's token, static curl 8.23.0 (pinned and SHA-256-checked in `test/integration/assets.mjs`) with `-K -` on stdin through a fake `host.network.dial`, a renamed copy of curl, then a reload that restores the snapshot and runs curl without uploading it again, and the same commands with the compiler off. Chrome debugging ports come from `SLICC_CDP_PORTS` (default `9390-9399`).
- `test/integration/seven.test.mjs` installs the packed tarball in seven itself. With `SLICC_BIOS_DIR` (a slicc-bios checkout with the runtime catalog, after `npm ci`) and `SLICC_KERNEL_TARBALL` when the checkout's own kernel predates magic binfmt rules (1.195.0), it uses slicc-bios's own `runtimes.mjs`: seven's fake npm serves this package and the published versions of its three dependencies, and **Install / Update → Optional packages → macOS** installs them. From seven's bash it then checks the missing-runtime message before the install, `./curl-macos --version` by binfmt, `darwin sh -c "exit 3"`, curl's exit code for a refused connection, `curl -K -` of `http://registry.npmjs.org/unkernel` through seven's network, an arm64e Mach-O (126 and the message), and a reload that runs curl from the warm snapshot. Without them it only checks that the packed tarball holds the three bundles, no binaries, and the three dependencies.

Releases come from `main` through semantic-release; never publish by hand.
