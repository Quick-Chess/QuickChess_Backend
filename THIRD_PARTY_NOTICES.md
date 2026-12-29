# Third-party notices

QuickChess's own code is under the [MIT License](LICENSE). It also uses the program below, which
has its own licence.

## Stockfish

- **What:** the chess engine that plays games against the computer (GitHub issues #16, #59).
- **Project:** https://stockfishchess.org, source at https://github.com/official-stockfish/Stockfish
- **Licence:** GNU General Public License v3.0 (https://www.gnu.org/licenses/gpl-3.0.html)
- **Version:** pinned in [scripts/install-stockfish.sh](scripts/install-stockfish.sh): the
  official release builds, checked by SHA-256.

**How we use it:**

1. **On the server (this repository):** installed unmodified, and run as a **separate program**
   that the game server talks to over the UCI protocol (stdin and stdout). It isn't linked into
   our code, and we don't distribute it: players never receive it. The GPL's distribution
   obligations don't apply to this use. We credit it in the README and in the app.
2. **In the app (planned, Quick-Chess/QuickChess_Frontend#129):** a WebAssembly build of
   Stockfish for post-game analysis. That build **is** distributed to players, so the frontend
   must ship it with its licence, a notice and a way to get its source. The maintainers confirm
   that approach before it is released (#63).

The Docker image (GitHub issue #236) contains the same unmodified binary. It is built on the machine
that runs it and never pushed to a public registry, so this is still use 1, not distribution.

If we ever ship the binary ourselves (for example in a Docker image we publish), its licence and
an offer of its source must go with it.
