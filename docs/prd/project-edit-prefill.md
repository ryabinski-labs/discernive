---
spec: spec-clarifier/v1
feature: project-edit-prefill
title: Project edit form shows saved values
status: complete
prompt: inline
prompt_sha256: 657236c560f340bb81e18c949a0862cb9c04c6580f39f4ec7add8c4d8a92b3fb
created: 2026-09-25
---

# PRD: Project edit form shows saved values

## 0. Source prompt

> when I click edit all the values shoud default to what was saved before

## 1. Problem

On the project edit screen (`/projects/:projectId/edit`, `frontend/src/pages/NewProjectPage.vue`) every field except test credentials is loaded from the saved project (from repo: `loadProject`, line 302). For credentials the API returns only `has_credentials` (from repo: `backend/internal/routes/projects.go:162`), so the form shows "Credentials set" and, on Replace, a blank bundle with the login method reset to password. An operator who wants to change one magic-link path, the identity keys, or the username must re-enter every credential field from memory, and a wrong login method fails the run at provisioning.

## 2. Target user

- **Primary:** A signed-in tenant operator editing an existing project in the Discernive web app.
- **Secondary:** API callers of `GET /projects/{id}`, who gain the non-secret credential fields in the response.
- **Explicitly not for:** Anyone wanting to read a stored password back; it stays sealed and is never returned.
- **Permissions:** Unchanged from repo: the fields are returned by the existing tenant-scoped `GET /projects/{id}`, so only callers already able to read and PATCH the project see them.
- **Job-to-be-done:** When I open Edit on a project, I want every field to show what I saved, so I can change one value without retyping the rest.

## 3. Outcome and success metric

- **Outcome this moves:** Edits to a project's login configuration no longer require re-entering unchanged values.
- **Primary KPI:** Share of edit-form saves that change credentials and send a password; measurement is out of scope for this release (A-004).
- **Baseline:** Not instrumented.
- **Target:** 100% of non-secret credential fields render with their saved value on edit, verified by the acceptance tests in §5.
- **Guardrail metrics:** Zero API responses containing a `password` value or any key outside the allowlist in §12.

## 4. Goals and non-goals

**Goals**
1. Edit mode opens with the saved login method and every saved non-secret credential field prefilled (DL-001).
2. A blank password field on save keeps the stored password (DL-002).
3. The credential fields are shown directly in edit mode with no Replace gate (DL-003).

**Non-goals**
1. Revealing the stored password in the form or API; rejected in DL-001.
2. A control to delete all stored credentials from a project (A-002).
3. Changes to create mode (`/projects/new`); it keeps its current empty defaults.

## 5. User stories and acceptance criteria

- **[P0]** As an operator, I want the edit form to show my saved credential settings, so that I can see how the project signs in.
  - [ ] Given a project saved with login method magic_link and request path `/auth/request-link`, when I open its edit page, then the login method select shows the magic-link option and the request path field shows `/auth/request-link`.
  - [ ] Given a project saved with login method self_provisioned, identity keys `app.identity.*` and onboarding path `/start`, when I open its edit page, then those three values are shown.
  - [ ] Given a project saved with username `qa@example.com` and a password, when I open its edit page, then the username field shows `qa@example.com`, the password field is empty and masked, and its hint reads "Saved. Leave blank to keep it."
  - [ ] Given a project with no stored credentials, when I open its edit page, then the login method is password and all credential fields are empty.
- **[P1]** As an operator, I want to save a change to one credential field without retyping the password, so that the stored password survives.
  - [ ] Given a password project, when I change only the username and save, then the stored bundle holds the new username and the original password, and a subsequent run dispatch receives both.
  - [ ] Given a password project, when I type a new password and save, then the stored password is replaced.
  - [ ] Given a password project, when I switch the method to magic_link and save, then the stored bundle contains no password and no username (A-001).
  - [ ] Given a project whose credential fields I did not change, when I save, then the PATCH body contains no credentials key and the stored bundle is byte-identical after the save.
- **[P1]** As a security reviewer, I want secrets never to leave the API, so that prefill does not leak passwords.
  - [ ] Given any project, when `GET /projects/{id}` or `GET /projects` is called, then the response contains no `password` value and no credential key outside the allowlist in §12.
  - [ ] Error: given the sealed bundle cannot be opened on read, then `GET /projects/{id}` still returns 200 with `has_credentials: true` and no credential fields, the edit page shows "Saved credentials could not be loaded. Re-enter them to change them." and the operator can still save other fields.

Priorities: **P0** release fails without it · **P1** ship-blocking unless waived · **P2** follow-up.

## 6. Experience notes

- Surface: the existing edit screen in `NewProjectPage.vue`; no new route.
- The "Credentials set / Replace credentials" notice and the "Cancel replace" button are removed in edit mode; the credentials fieldset renders its fields directly, prefilled (DL-003).
- Loading: the existing `loadStatus` loading state covers the credential fields; no separate spinner.
- Error: the unseal failure message in §5 is shown as an InlineNotice with tone warn inside the credentials fieldset.
- The password field is type password, empty, and shows the hint "Saved. Leave blank to keep it." only when a stored password exists.
- **Accessibility bar:** WCAG 2.2 AA, matching the existing form components.

## 7. Scope

**In scope:** API response field for non-secret credentials; merge-on-PATCH for the password; edit-form prefill and removal of the Replace gate; unit and component tests.
**Out of scope:** Password reveal; deleting credentials; create-mode changes; the GitHub token and AgentDraft integration fields, which already have their own saved-state handling.
**Dependencies:** `secrets.Manager` for opening the sealed bundle on read (from repo: `projects.OpenCredentialsForRunDispatch`).
**Constraints:** Go backend and Vue 3 frontend; ships through a pull request and CI, never a direct push to main.

## 8. Risks and open questions

| ID | Risk or question | Type | Owner | Resolve by |
|---|---|---|---|---|
| R-001 | The response now unseals credentials on read, relaxing the AC4 rule that the response reads only the length; a bug in the allowlist leaks a secret. | Risk | Backend | Covered by the §5 security criteria before merge |

## 9. Instrumentation

| Event | Trigger | Properties | Purpose |
|---|---|---|---|
| none | No new events in this release | none | Out of scope per A-004 |

## 10. Rollout and rollback

- **Strategy:** Full release on merge to main through the existing CD pipeline; no feature flag.
- **Rollback trigger:** Any single API response observed containing a password value, or any report of a stored password lost after an edit save, reverts the PR.
- **Migration or backfill:** None; the sealed bundle format is unchanged, so the revert is lossless.

## 11. Compliance gates

- [ ] Security review of the credential allowlist and the unseal-on-read path (R-001). No other gates apply because no new personal data is collected.

## 12. Data and integrations

- **Stored:** `projects.credentials` sealed name/value map, format unchanged.
- **Returned (new):** `credentials_summary` on the project response, containing only these keys when present: `login_method`, `username`, `login_request_path`, `login_verify_path`, `login_token_param`, `identity_keys`, `onboarding_path`, plus `has_password` (bool). Any other key is treated as secret (A-003).
- **Login method inference:** `login_method` if stored, else magic_link when any `login_*_path` or `login_token_param` key is present, else password (A-005).
- **Merge on PATCH:** when the incoming map omits `password` and the resolved login method equals the stored one, the stored `password` and any non-allowlisted keys are carried over; otherwise the incoming map replaces the bundle.
- **Migration:** none.
- **Integrations:** `secrets.Manager` (in-process); tests use the existing test key manager in `backend/internal/projects/service_test.go`.

## 13. Non-functional requirements

- `GET /projects/{id}` p95 latency increases by no more than 20 ms from the added unseal, measured in the backend handler test benchmark.
- 0 secret values in any project API response, enforced by a test that seeds a password and every non-allowlisted key and asserts none appear.
- Performance of `GET /projects` list is out of scope beyond the 0-secret rule; the list omits `credentials_summary` (A-006).

## 14. Assumptions

| ID | Dimension | Assumption | Why this default | Overturn if |
|---|---|---|---|---|
| A-001 | states | Switching login method on save replaces the whole bundle, dropping the stored password and the other method's fields. | Mirrors buildCredentials, which sends only the selected method's fields so the runner never guesses. | You want a password kept when switching away and back. |
| A-002 | non_goals | No control to remove all credentials from a project in this release. | Not asked for; the current form has none either. | You need to turn a logged-in project back into an anonymous one. |
| A-003 | data | Any credential key not in the §12 allowlist is treated as secret: never returned, carried over on a merge save. | API-created projects can store arbitrary names; failing closed is safer. | A new non-secret key is added to the runner. |
| A-004 | rollout | No analytics events or KPI tracking are added. | A form-prefill fix has no metric worth the instrumentation cost. | Product wants edit-funnel data. |
| A-005 | data | Magic-link bundles, which store no login_method key, are inferred from their login_* keys; a bundle with none of the known keys shows as password. | Matches how buildCredentials writes each method today. | The runner changes how it detects the method. |
| A-006 | outputs | Only GET /projects/{id} returns credentials_summary; the list endpoint does not. | The edit form reads only the single-project endpoint, and unsealing every project on list costs time for nothing. | Another screen needs the summary on the list. |

## 15. Decision log

| ID | Dimension | Question | Options offered | Answer | Applied in |
|---|---|---|---|---|---|
| DL-001 | purpose | Which values should the edit form default to the saved ones? | A. Non-secret credential fields, password stays sealed (recommended) B. Everything including the decrypted password C. Login method only D. A different field | A | §1, §4, §12 |
| DL-002 | states | When only non-secret fields change and the password is blank, what does save do? | A. Keep the stored password via backend merge (recommended) B. Require retyping the password C. Clear it when the method changes | A | §5, §12 |
| DL-003 | interface | Keep the Credentials set / Replace gate? | A. Show prefilled fields directly, send credentials only when changed (recommended) B. Keep the Replace gate, open prefilled | A | §4, §6 |
| DL-004 | acceptance | Which stories must ship in this release? | A. Prefill saved credentials B. Keep password on save C. No secrets in API responses | A only; B and C are P1 | §5 |

## Coverage

| Dimension | Status | Ref |
|---|---|---|
| purpose | specified | §1, DL-001 |
| actors | specified | §2 |
| permissions | specified | §2 |
| triggers | specified | §5 |
| inputs | specified | §5, §12 |
| outputs | assumed | §12, A-006 |
| states | assumed | §5, DL-002, A-001 |
| errors | specified | §5, §6 |
| interface | specified | §6, DL-003 |
| data | assumed | §12, A-003, A-005 |
| integrations | specified | §12 |
| non_functional | specified | §13 |
| constraints | specified | §7 |
| non_goals | assumed | §4, A-002 |
| acceptance | specified | §5, DL-004 |
| rollout | assumed | §10, A-004 |
