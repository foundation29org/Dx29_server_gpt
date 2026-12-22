<div style="margin-bottom: 1%; padding-bottom: 2%;">
	<img align="right" width="100px" src="/img/logo-Dx29.png">
</div>			

DxGPT Server
===============================================================================================================================

#### 1. Overview
DxGPT is a diagnostic decision support tool based on advanced AI language models. From a description of symptoms it generates a list of possible diseases and the information that would help refine it. Because the models can make mistakes, DxGPT is a support tool for professionals and **must not be used as a substitute for medical judgment**.

This repository is the API (Node.js / Express). The web client lives here: [DxGPT client](https://github.com/foundation29org/Dx29_client_gpt).

For evaluation methodology and results, see the [evaluation repository and the associated article](https://github.com/foundation29org/dxgpt_testing).

#### 2. Getting started

Use Node.js 22 (see `package.json` for the pinned version) and Docker with the Compose plugin. Start Docker Desktop or your Docker engine first. From the repository root:

```bash
npm ci
cp -n config.js.sample config.js
cp -n env.local.example env.local
docker compose up -d --wait
npm run dev:local
```

In another terminal:

```bash
curl --fail http://127.0.0.1:8443/api/internal/health
```

Compose runs **MongoDB**, a local substitute for Azure Cosmos DB for MongoDB, and **Azurite**, an Azure Blob Storage emulator. MongoDB stores app records such as diagnosis sessions, permalinks, feedback, and cost tracking. Azurite stores uploads; it exposes only Blob Storage. Both persist data in Docker volumes. Firebase is not used by this API.

For legacy `.doc` conversion, enable `GOTENBERG_URL` in `env.local` and run `docker compose --profile documents up -d --wait` before starting the API. Compose doesn't emulate Azure Web PubSub, Azure OpenAI/Foundry, Translator, Document Intelligence, Perplexity, or SendGrid. Flows that call those services still need development credentials. Use only synthetic data locally.

Stop the API with `Ctrl+C` and stop the containers with `docker compose --profile documents down`. The named volumes are kept.

To run the JavaScript test suite without sending telemetry to Azure:

```bash
CLIENT_SERVER=http://localhost:4200 npm test
```

#### 3. API contract

The public OpenAPI contract is in `docs/apim`.

```bash
npm run validate-openapi
npm run swagger-ui
```

<p>&nbsp;</p>


<div style="border-top: 1px solid !important;
	padding-top: 1% !important;
	padding-right: 1% !important;
	padding-bottom: 0.1% !important;">
	<div align="right">
		<img width="150px" src="/img/logo-foundation-twentynine-footer.png">
	</div>
	<div align="right" style="padding-top: 0.5% !important">
		<p align="right">
			Copyright © 2025-2026
			<a style="color:#009DA0" href="https://www.foundation29.org/" target="_blank"> Foundation29</a>
		</p>
	</div>
</div>
