# Third-party runtime notices

## Backend runtime

- graphiti-core — Apache-2.0
- openai — Apache-2.0
- Neo4j Python driver — Apache-2.0 AND Python-2.0
- FastAPI — MIT
- Uvicorn and HTTPX — BSD-3-Clause
- Pydantic and pydantic-settings — MIT
- python-multipart — Apache-2.0
- pypdfium2 — Apache-2.0 OR BSD-3-Clause. The bundled PDFium uses a BSD-style license. The wheel includes its dependency notices under `licenses/BUILD_LICENSES`. [pypdfium2 license details](https://github.com/pypdfium2-team/pypdfium2#license)
- trafilatura — Apache-2.0
- dnspython — ISC

## Frontend runtime

- The browser build includes versions, copyright notices, and license text for its permissively licensed components. [Permissive dependency licenses](frontend/public/third-party/PERMISSIVE-LICENSES.txt)
- libavoid-js 0.4.5 with Adaptagrams libavoid — LGPL-2.1-or-later. [Notice and corresponding source links](frontend/public/third-party/libavoid/NOTICE.txt) · [License](frontend/public/third-party/libavoid/LICENSE)
- elkjs 0.12.1 — published as EPL-2.0 OR GPL-3.0-or-later, distributed here under EPL-2.0. [Notice and source links](frontend/public/third-party/elkjs/NOTICE.txt) · [License](frontend/public/third-party/elkjs/LICENSE.md) · [Published package metadata](https://registry.npmjs.org/elkjs/0.12.1)

The project permits unmodified weak-copyleft libraries shipped as separate files. The frontend build copies the pinned libavoid JavaScript and WebAssembly files and the bundled ELK JavaScript file byte-for-byte into `dist/assets/`. It also copies their notices and licenses into `dist/third-party/`. [Project dependency policy](docs/requirements/13-setup.md#requirements)
