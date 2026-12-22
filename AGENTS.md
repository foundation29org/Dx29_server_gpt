<!-- agents-md:begin overview -->

# Dx29_server_gpt

> 🩺 DxGPT server: Node.js/Express API on Azure that orchestrates LLMs for differential diagnosis

- Repository: `foundation29org/Dx29_server_gpt`
- Main language: JavaScript
- Topics: `ai`, `azure`, `dxgpt`, `foundation29`, `healthcare`, `llm`, `nodejs`, `rare-diseases`
- Default branch: `main` (protected: changes only through pull requests)

> **This file is not finished.** Sections marked `TODO(agent)` are waiting for information. If your work teaches you something one of them asks for, write it there before you finish, even if the task did not ask for it, and tell the user. See "Keeping this file up to date" at the end.

<!-- agents-md:end overview -->

## Project overview

- This Express API backs `foundation29org/Dx29_client_gpt`, a clinical decision-support tool for exploring possible diagnoses. It does not replace medical judgment.
- In Azure, Mongoose connects to the Cosmos DB API for MongoDB for diagnosis sessions, permalinks, feedback, and cost tracking. Blob Storage handles uploads, and Web PubSub sends progress and results to the client.
- Diagnostic and document workflows call services such as Azure OpenAI/Foundry, Translator, and Document Intelligence. Some also use Perplexity; internal support notifications use SendGrid.

<!-- agents-md:begin commands -->

## Setup, build and test commands

These commands are the ones CI runs on every pull request, so they are known to work in a clean environment. Run them before opening a pull request.

### Node.js

Verified by CI: `.github/workflows/ci.yml` → job `node`.

- Runtime: Node.js 22
- Install dependencies: `npm ci`
- Create the config files from the samples: `for f in *.sample; do cp -n "$f" "${f%.sample}"; done`
- Syntax check: CI runs `node --check` on every `.js`, `.cjs` and `.mjs` file outside `node_modules`.
- Other npm scripts: `start`, `serve`, `dev`, `test`, `validate-openapi`, `swagger-ui`, `cost:daily-durations`

CI does not run automated tests for this repository yet.
`package.json` has a `test` script, but CI does not run it: it may need a database, network access or secrets. Check what it needs before relying on it.

<!-- agents-md:end commands -->

## Project structure and entry points

- `index.js` starts the HTTP server; `app.js` sets up middleware and mounts `routes/` under `/api`.
- `controllers/` handles requests, `services/` contains workflows and external clients, and `models/` defines Mongoose collections. `db_connect.js` creates the shared database connection. Tests are in `test/`.

## Running locally

Follow the README to create the ignored `config.js` and `env.local` files from their templates, then run `docker compose up -d --wait` followed by `npm run dev:local`. The local launcher loads `NODE_ENV`, `PORT`, `CLIENT_SERVER`, `MONGODB_URI`, and `AZURE_STORAGE_CONNECTION_STRING` from `env.local`; `GOTENBERG_URL` is optional. The health endpoint checks that the process is responding, not whether external services are available.

## Code style and conventions

The server uses CommonJS (`require` and `module.exports`). Keep route wiring in `routes/`, request handling in `controllers/`, and external SDK clients in `services/`. Add Node tests as `test/*.test.js` so the test script discovers them.

## Testing instructions

See the README for running `npm test` without Azure telemetry. For focused checks, run `node --test test/<name>.test.js` with the same environment setting. Tests that cover routes or services can stub external clients rather than using real Azure credentials. For local startup changes, run the Compose services, start the API as documented, and check `GET /api/internal/health`.

<!-- agents-md:begin common -->

## Working agreement (GitHub Flow)

Every change follows the same flow, whether a person or an agent makes it, locally or in the cloud.

1. **Start from an issue.** If the task has no issue yet, create one with one of the organization's issue templates and fill in every section. Do not open blank issues.
   - Pick the template that fits: 🐛 Bug, 🚀 New feature, ✨ Enhancement, 🛠️ Technical task, 🗺️ Epic or 🔬 Spike.
   - With the GitHub CLI: `gh issue create --template "<template name>" --project "Sprints Foundation 29"`.
   - Every issue must be in the project [Sprints Foundation 29](https://github.com/orgs/foundation29org/projects/1). Issues created from the templates in the web UI are added automatically; issues created with the CLI or the API are not, so pass `--project`.
2. **Create a branch** from the default branch: `<type>/<issue-number>-<short-description>`, for example `fix/123-login-timeout`. Never commit to the default branch: it is protected and only accepts pull requests.
3. **Commit in small steps** with [Conventional Commits](https://www.conventionalcommits.org/) messages: `feat:`, `fix:`, `docs:`, `chore:`, `refactor:`, `test:`.
4. **Open a pull request** that links the issue with `Closes #<number>`. Describe what changed and how you verified it. If the change touches the user interface, add before and after screenshots.
5. **Watch the checks.** Run `gh pr checks --watch`. If a check fails, read the log (`gh run view <run-id> --log-failed`), fix the cause, push again and repeat until every check is green. The work is not done while a check is red.
6. **Do not merge your own pull request** unless a person asks you to. A person reviews and merges.
7. **Before you report back, check this file.** If a `TODO(agent)` section asks for something you learned during the task, fill it in, even if the task did not succeed (for example, list what was missing to run the project). Tell the user what you added.

## Security considerations

- Never commit secrets, tokens, connection strings or real environment files. Only `*.sample` files with fake values are committed; real values live in GitHub environments, Azure Key Vault or local files listed in `.gitignore`.
- Do not add a dependency unless the task needs it. Dependabot keeps dependencies up to date through pull requests.
- Code scanning, secret scanning and Dependabot alerts are enabled. Fix alerts through the same flow: issue, branch, pull request.

## Keeping this file up to date

This file has two kinds of content:

- **Blocks between `agents-md:begin` and `agents-md:end` markers** are generated from the repository settings and its CI workflow by [foundation29org/.github](https://github.com/foundation29org/.github). Do not edit them here: change the CI workflow or the template, and the next sync updates them.
- **Sections marked `TODO(agent)`** are filled in by whoever works on this repository next. Whenever your work teaches you something a `TODO(agent)` section asks for (for example, what the project needs to run locally), replace the marker with what you learned before you finish, even if the task did not ask for it. Keep it short and factual, do not invent anything you have not checked in the code, and tell the user that you updated AGENTS.md. If you are working on a pull request, include the change in it.

<!-- agents-md:end common -->
