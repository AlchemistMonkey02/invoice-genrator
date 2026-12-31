# Invoice Generator Backend API

Zero-dependency Node.js (>=22) + SQLite (`node:sqlite`) production API service.

## Run Locally / Production

```bash
npm start
```

## Environment Variables
- `PORT` (default `5001`)
- `HOST` (default `0.0.0.0`)
- `DB_PATH` (default `./bills.db`)
- `CORS_ORIGIN` (default `*`)

## Endpoints
- `GET /` or `GET /health` — Service health & bill count
- `GET /api/bills?q=` — List or search saved bills
- `GET /api/bills/:id` — Get a single bill by ID
- `POST /api/bills` — Create a new bill
- `PUT /api/bills/:id` — Update an existing bill
- `DELETE /api/bills/:id` — Delete a bill
- `POST /api/translate` — Batch translate bill text (`en` / `hi`)
