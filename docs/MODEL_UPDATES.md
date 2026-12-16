# Updating Agent Models in Discernive

This guide explains how to update, replace, and configure Google Gemini models and their pricing in Discernive.

---

## 1. Architecture Overview

Discernive organizes model selection into two operational tiers:

- **`deep` (Reasoning Tier)**: Used for comprehension. Analyzes codebase structure, reads code, and enumerates capabilities. Requires strong reasoning depth.
- **`fast` (Tool Execution Tier)**: Used for testing and validation. Executes high volumes of browser and API tool actions where per-call latency and token efficiency are primary.

Each tier specifies a fallback degrade chain (ordered list of models). If the primary model is unavailable or retired by the provider, the runtime gracefully falls back to the next candidate in the chain.

Every model in a chain **must** have a defined pricing rate in the pricing table. Missing rates cause `UnknownModelRateError` to protect budget caps from running unpriced turns.

---

## 2. Configuration Files

- **`config/models.json`**: Primary, human-editable configuration file at repository root.
- **`config/models.schema.json`**: JSON Schema providing IDE auto-completion and validation.
- **`runner/src/config/models.json`**: Runner runtime bundle copy synced by the update script.
- **`runner/src/config/models.ts`**: Typed TypeScript module providing `MODEL_CHAIN` and `GEMINI_MODEL_RATES` to the runner.

### Example Configuration (`config/models.json`)

```json
{
  "$schema": "./models.schema.json",
  "chains": {
    "deep": [
      "gemini-3.1-pro-preview",
      "gemini-3.8-flash",
      "gemini-2.5-flash"
    ],
    "fast": [
      "gemini-2.5-flash",
      "gemini-3.8-flash"
    ]
  },
  "pricing": {
    "gemini-3.8-flash": {
      "inputPerMillion": 0.75,
      "outputPerMillion": 3.75,
      "cachedInputPerMillion": 0.075
    }
  }
}
```

---

## 3. How to Update Models

### Option A: Using the Automated CLI Helper (Recommended)

Run `./scripts/update-models.sh` with the `--replace` flag:

```bash
# Example: Replace gemini-3.7-flash with gemini-3.8-flash
./scripts/update-models.sh --replace gemini-3.7-flash gemini-3.8-flash \
  --input 0.75 \
  --output 3.75 \
  --cached 0.075
```

If you don't pass `--input/--output/--cached`, the script will automatically inherit rates from the model being replaced if available.

### Option B: Manual Edit and Sync

1. Open `config/models.json` in your editor.
2. Update the desired model strings in `chains.deep` or `chains.fast`.
3. Add or update the model's pricing in `pricing` (rates are USD per 1M tokens from [Google Gemini API Pricing](https://ai.google.dev/gemini-api/docs/pricing)).
4. Run the update script to validate, sync, build, and test:

```bash
./scripts/update-models.sh
# or from the runner directory:
npm --prefix runner run update-models
```

---

## 4. Live API Validation

To verify that the configured model names are currently active and not returning `404 Not Found` (such as deprecated preview models):

```bash
export GEMINI_API_KEY="your-gemini-key"
./scripts/update-models.sh --check-api
```

This pings Google's `models/{model}` endpoint for every model in the active chains before running the build and test suites.

---

## 5. Verification & Checklist

Before committing any model updates:

1. **Run tests**:
   ```bash
   npm --prefix runner test
   ```
2. **Review git diff**:
   ```bash
   git diff config/models.json runner/src/config/models.json
   ```
3. **Commit changes**:
   ```bash
   git add config/models.json runner/src/config/models.json runner/src/config/models.ts runner/src/sdk/gemini/
   git commit -m "chore(models): update model to gemini-3.8-flash"
   ```
