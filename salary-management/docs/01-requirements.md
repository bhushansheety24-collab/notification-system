# ACME Salary Manager — Requirements (one page)

## Goal
Replace the spreadsheets ACME's HR team uses to manage pay for **~10,000 employees in many countries** with a web app where the **HR Manager** can (1) keep salary records accurate and (2) answer questions about how the org pays people, in seconds instead of hours of spreadsheet work.

**Success looks like:** the HR Manager finds any employee in < 1 s, changes a salary in under a minute with a recorded reason, and answers questions like "what do we pay Software Engineers in Germany?" or "which country costs the most?" without exporting anything.

## Persona and top jobs-to-be-done
**HR Manager** (one trusted user, comfortable with Excel, not technical).
1. *"Find an employee and see their pay."* Search by name, email or employee code, and filter by country, department or job title.
2. *"Hire, update and remove employees."* Add, edit and delete records with validation, so bad data cannot get in the way it does in Excel.
3. *"Give someone a raise, and know why their pay changed."* Each salary change is stored with its effective date and reason. This is the audit trail a spreadsheet loses.
4. *"Understand how we pay."* Payroll and headcount by country and department, min/median/max per job title within a country, and the salary distribution.

## In scope (v1)
| Area | Features |
|---|---|
| Employee directory | Server-side paginated table, full-text-ish search, filters (country, department, job title), sortable columns |
| Employee CRUD | Create, edit and delete, with validation on both client and server (email unique, salary > 0, currency must match country) |
| Salary changes | Dedicated "change salary" action with effective date and reason. Per-employee salary history timeline |
| Insights | Org KPIs (headcount, annual payroll in USD, median salary in USD). Per-country stats in **local currency** (min, p25, median, p75, max, avg). Per job title within a country. Per department (USD). Salary distribution histogram |
| Multi-currency | Each country has one currency. Cross-country totals are converted to USD with a **fixed, stored FX table** |
| Data | SQLite with a schema, indexes and constraints. Deterministic seed of 10,000 realistic employees |
| Quality | Unit and API tests, typed end to end, one-command local run, container for deployment |

## Deliberately left out (and why)
| Left out | Why |
|---|---|
| **Authentication / roles (RBAC)** | One persona, one trusted user. Real auth belongs to the company SSO and is not worth rebuilding badly. v1 ships with **optional HTTP Basic auth** (env-configured) so a deployed demo isn't wide open. |
| **Payroll processing** (tax, deductions, payslips, payments) | A different product with legal exposure in every country. This tool manages *compensation data*, not *payroll runs*. |
| **Live FX rates** | Live rates make figures change from one day to the next for no business reason and add an external dependency. Fixed, auditable rates in a table are what finance teams use for planning, and they are easy to update. |
| **Bonus, equity, benefits (total comp)** | Base salary answers most "how do we pay" questions. The schema leaves room to add components later. |
| **Gender / ethnicity and pay-equity analysis** | Sensitive personal data that needs legal review and consent handling. Too high-stakes to fake in v1, but it is the first candidate for v2. |
| **Excel import/export** | Valuable for migration, but import needs careful validation and conflict UX. The seed script shows bulk loading. CSV export is the first item for v2. |
| **Org chart / managers, approvals workflow** | Useful, but no listed job needs them. Approvals need several personas. |
| **Soft-delete / archival** | v1 hard-deletes with a confirmation, and history rows cascade. A real deployment would keep leavers for retention rules. Noted as a known gap. |

## Non-functional requirements
- **Performance:** list queries < 50 ms and the insights page < 200 ms at 10k rows (indexed SQLite, server-side pagination).
- **Correctness:** money is stored as **integer minor units** (no floating-point drift). Validation is shared between the API and the UI.
- **Operability:** single container, a single SQLite file, a health endpoint, and seeding is idempotent and deterministic.

## Assumptions
Annual base salary only. One currency per country. Job titles and departments are free text picked from known lists in the UI. "Now" is when the request runs. History starts from the seed.
