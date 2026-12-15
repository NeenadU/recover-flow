# RecoverFlow TallyPrime Sync Agent

Standalone Windows Python service that connects locally to TallyPrime (`XML/HTTP` or `JSON` interface) and synchronizes Customers (Sundry Debtors), Sales Vouchers, Receipt Vouchers, and Bill-wise references to RecoverFlow over outbound HTTPS.

## Security Model

- Runs locally on the Windows machine hosting TallyPrime; **never** exposes Tally's local port (default `9000`) to the internet.
- Never uses or stores a Supabase `service_role` key.
- Authenticates using a short-lived, single-use pairing code generated in RecoverFlow **Settings → Integrations**, exchanged once for a scoped device credential (`rfa_...`).
- Encrypts the device credential locally via **Windows DPAPI** (`CryptProtectData`) in `.credentials.dat` and redacts tokens/codes in all logs.

## Setup on Windows

1. Ensure TallyPrime is running with **Client/Server Configuration** enabled on port `9000` (F1 Help → Settings → Connectivity → Client/Server configuration).
2. Install Python 3.10+ and install dependencies, then create an environment-specific config (`config.staging.json` or `config.production.json`, both gitignored):
   ```powershell
   cd tally-sync-agent
   pip install -r requirements.txt
   copy config.example.json config.staging.json
   # Fill in staging api_base_url and supabase_anon_key (never paste service_role keys)
   ```
3. Test local TallyPrime connectivity:
   ```powershell
   python -m app.main --config config.staging.json test-tally
   python -m app.main --config config.staging.json companies
   ```
4. Generate a pairing code in RecoverFlow (**Settings → Integrations → Connect TallyPrime**) and pair the agent:
   ```powershell
   python -m app.main --config config.staging.json pair --code RF-XXXX-XXXX
   ```
5. Run a one-time sync or start the background daemon (or set `RECOVERFLOW_AGENT_CONFIG=config.production.json` for production):
   ```powershell
   python -m app.main --config config.staging.json sync-once --type initial
   python -m app.main --config config.staging.json daemon
   ```

## Troubleshooting

- **Unable to reach TallyPrime at `http://localhost:9000`**: Verify TallyPrime is running and the ODBC/HTTP port in Tally settings matches `tally_port` in `config.json`.
- **Company mismatch error**: Open the bound company in TallyPrime or update the company selection in RecoverFlow **Settings → Integrations**.
- **HTTP 401/403**: The device token was revoked or disconnected; generate a new pairing code in RecoverFlow and re-run `pair`.

## Running Automated Mock Tests

```powershell
python -m unittest discover -s tests -v
```
