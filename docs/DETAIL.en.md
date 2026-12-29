# TRAE multi-account models & quota (dsh-trae-cai)

This plugin binds TRAE model access and balance readouts to the same account configuration. Whichever per-account group (`trae-multi-<key>`) you select in the model picker is the account whose credentials are used for requests and whose balance appears on the optional composer chip.

## Credential roles (important)

TRAE model credentials and enterprise console balance credentials are two separate things upstream:

| Credential | What it is used for | Can it call models alone? |
|---|---|---|
| PAT (Personal Access Token) or Cloud-IDE JWT | Call models, fetch model catalog, read personal credits | Yes |
| One-click browser OAuth sign-in | Call models with automatic token refresh | Yes |
| Enterprise console e-mail + password | **Enterprise seat balance lookup only** (`X-Cloudide-Tob-Session` cookie) | **No** (console session cannot call model APIs) |

## What balances are shown

- **Enterprise accounts**: each card shows the enterprise seat quota (total, used, remaining, cycle reset time, and top models by spend).
  - Enter the console e-mail and password of the **same member** who owns the model login. If the console `userId` and model `userId` differ, the seat balance is withheld and a "seat binding mismatch" notice is shown so another member's seat is never misattributed.
  - Usage rows with missing cost fields are flagged (`*` / `≥`) rather than silently treated as confirmed zero.
- **Personal accounts**: each card shows the personal credit balance associated with the model login.
- Enterprise seat money and personal credits are never mixed into one blended percentage.

## Model selection & composer chip

- **Model selection**: expand "Available models" on an account card to search, select all, clear, or restore recommended models. `listModels` advertises only checked models.
- **Composer chip**: off by default. Enable it under **Settings → TRAE Multi → Composer display settings** to toggle account name, balance, and reset date and to choose its position (right of the composer or in the dock below it).
  - The chip appears **only when the current session uses a model from this plugin**; other providers render nothing.
  - Clicking the chip opens a switcher to change the current session's account or specific model.

## Data, privacy & risk notice

- Secrets live in DSH's credential store (`ctx.credentials`); non-secret settings live in `$DSH_HOME/dsh-trae-multi.settings.json`. The plugin never edits your profile's `cordis.patch.yml` and never touches other plugins' slots.
- Credentials are only sent to official TRAE HTTPS origins (`*.trae.cn`, `trae-api-cn.mchost.guru`). Untrusted `host` values from OAuth callbacks are ignored.
- Model calls, catalog fetches and token exchange/refresh targets are also verified against official TRAE origins: if an account's gateway address is edited to a private host, the request is refused with a notice to restore the official address, and no token leaves the machine.
- The plugin's settings endpoints only accept same-origin requests from the DSH web UI; cross-origin browser requests are refused.
- Note: in-app labels are currently written in Chinese; only the settings navigation title and a few prompts are translated.
- **Risk notice**: this plugin calls TRAE's non-public client/console APIs, which may violate TRAE's terms of service and could lead to rate limits or account restrictions. Use at your own risk.
