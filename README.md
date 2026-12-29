# agent-team-board

A local page for running several Claude Code agents on one repository and seeing what each is doing.

![Architecture](docs/architecture.png)

## The app: Agent board

![Agent board](docs/screenshot.png)

[Watch the demo](docs/demo.mp4)

```sh
npm install
BOARD_REPO=/path/to/your/repo npm start
```

## Workflow

![Workflow](docs/workflow.png)

## Results

No measurements. The server starts and serves its page.

## Run it

Needs Node 20+, and `claude` and `gh` signed in. The board works on the repository it sits in.

```sh
npm install
npm start    # http://127.0.0.1:4747
```

## Limits

No automated tests. Secret hiding is pattern matching and can miss things. Set your CI job names in `lib/github.mjs`. Plane uses the macOS keychain (service `agent-board-plane`).
