# Statement format

> **Synthetic.** The sample statement is modelled on the general shape of a paybill or till "transaction
> details" export. It is **not** copied from a real export and has **not** been checked against one. Treat the
> parser as a documented example to adapt. Names and numbers in the demo are invented (`0700 000 xxx`).

Parsing lives in [`shared/statement.ts`](../shared/statement.ts) and [`shared/csv.ts`](../shared/csv.ts);
matching in [`shared/matching.ts`](../shared/matching.ts). Tests: [`tests/statement.test.ts`](../tests/statement.test.ts).

## Columns

A header row, then one transaction per row. Columns are found by header name (case-insensitive), in any order.

| Column                  | Accepted names                                                            | Required | Example                      |
| ----------------------- | ------------------------------------------------------------------------- | -------- | ---------------------------- |
| Receipt                 | `Receipt No`, `Receipt No.`, `Receipt Number`, `Code`, `Transaction Code` | yes      | `SKS1A2B3C01`                |
| Time                    | `Completion Time`, `Time`, `Date`, `Received At`                          | yes      | `2026-11-27 08:12:05`        |
| Amount in               | `Paid In`, `Amount`, `Credit`                                             | yes      | `15,000` or `15000.00`       |
| Account (the unit code) | `A/C No`, `Account`, `Account Number`, `BillRefNumber`, `Ref`             | no       | `A102`, `a-102`              |
| Phone                   | `Phone`, `MSISDN`, `Other Party Info`                                     | no       | `254700000102 - OTIENO DEMO` |
| Name / details          | `Name`, `Sender`, `Details`                                               | no       |                              |
| Status                  | `Transaction Status`, `Status`                                            | no       | `Completed`                  |
| Withdrawn               | `Withdrawn`, `Paid Out`, `Debit`                                          | no       |                              |

## Rules

- **Receipt** is 8 to 12 letters or digits, upper-cased, and unique: a receipt already recorded (by any route,
  including a prompt payment) is skipped and counted as "already recorded".
- **Time** without a zone is Nairobi time. Accepted: `YYYY-MM-DD HH:mm[:ss]`, `DD-MM-YYYY HH:mm[:ss]`, and ISO
  with a zone.
- **Amount** is whole shillings. `500.00` is accepted; `500.50` is refused with the row number.
- A row with a status other than `Completed`, no money in, or a repeated receipt is listed under "Rows not used"
  with the reason. A row that cannot be read is listed under "Rows that could not be read". Nothing is
  silently dropped and nothing is guessed.
- **Limits:** 1 MB and 5,000 rows.

## What happens to each line

1. The account text is normalised (case, spaces, dashes, dots and similar are ignored). If it equals the code
   of a unit whose lease covers the payment date, the line is **applied** to that lease, oldest charge first.
2. Otherwise it goes to the **exceptions queue** with ranked suggestions:
   - a unit code one edit away (a typo such as `A1O3`), or
   - a tenant whose keyed phone hash matches the line's number, or
   - the unit's most recent lease, when the unit code is right but the lease had already ended.
3. A person accepts a suggestion, picks another lease, or dismisses the line with a reason. Nothing fuzzy is
   ever applied automatically.

## Sample

```csv
Receipt No,Completion Time,Details,Transaction Status,Paid In,Withdrawn,A/C No,Phone
SKS1A2B3C01,2026-11-27 08:12:05,Pay Bill from 254700000102 - OTIENO DEMO,Completed,15000,,A102,254700000102
SKS1A2B3C03,2026-11-27 11:03:12,Pay Bill from 254700000103 - ACHIENG DEMO,Completed,23000,,A1O3,254700000103
SKS1A2B3C04,2026-11-27 13:27:44,Pay Bill from 254700000104 - KIPROP DEMO,Completed,23000,,,254700000104
```

The demo's "Load the sample statement" button builds a file like this, dated yesterday and today, with one line
for each path above.
