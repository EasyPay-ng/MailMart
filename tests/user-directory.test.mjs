import test from "node:test";
import assert from "node:assert/strict";
import {
  filterUsers, sortUsers, matchesUser, summarizeLedger, csvCell, safeImageSrc, extraFields, displayNameOf
} from "../js/user-directory.js";

const at = (iso) => ({ toDate: () => new Date(iso), toMillis: () => Date.parse(iso) });

const ada = { uid: "u-ada", displayName: "Ada Obi", username: "ada", email: "Ada@Example.com",
  phone: "08031234567", referralCode: "MM-u-ada", balance: 500, isSeller: true, createdAt: at("2026-03-01") };
const bayo = { uid: "u-bayo", displayName: "", username: "bayo", email: "bayo@example.com",
  phone: "", balance: 0, isSubAdmin: true, createdAt: at("2026-05-01") };
const chi = { uid: "u-chi", displayName: "Chi", email: "chi@example.com", balance: 9000, isAdmin: true };
const everyone = [ada, bayo, chi];

test("user search covers name, email, username, ID, referral code and Nigerian phone formats", () => {
  for (const term of ["", "  ada obi ", "example.COM", "u-ada", "mm-u-ada", "0803", "+234 803 123 4567", "2348031234567", "0803-123-4567"]) {
    assert.equal(matchesUser(ada, term), true, term);
  }
  assert.equal(matchesUser(ada, "0909"), false);
  assert.equal(matchesUser(bayo, "08031234567"), false);
  assert.equal(matchesUser(bayo, "bayo"), true);
  assert.equal(displayNameOf(bayo), "bayo");
});

test("users filter by role and sort, keeping profiles without a join date", () => {
  assert.deepEqual(filterUsers(everyone, { role: "seller" }), [ada]);
  assert.deepEqual(filterUsers(everyone, { role: "subadmin" }), [bayo]);
  assert.deepEqual(filterUsers(everyone, { role: "admin" }), [chi]);
  assert.deepEqual(filterUsers(everyone, { role: "funded" }), [ada, chi]);
  assert.deepEqual(filterUsers(everyone, { role: "seller", term: "bayo" }), []);
  const order = (by) => sortUsers(everyone, by).map((user) => user.uid);
  assert.deepEqual(order("newest"), ["u-bayo", "u-ada", "u-chi"]);
  assert.deepEqual(order("oldest"), ["u-chi", "u-ada", "u-bayo"]);
  assert.deepEqual(order("name"), ["u-ada", "u-bayo", "u-chi"]);
  assert.deepEqual(order("balance"), ["u-chi", "u-ada", "u-bayo"]);
  assert.equal(everyone[0], ada, "sorting must not reorder the caller's list");
});

test("ledger totals reconcile refunds and ignore money that never moved", () => {
  const row = (direction, status, amount) => ({ direction, status, amount });
  const totals = summarizeLedger([
    row("credit", "approved", 5000),
    row("credit", "completed", 0.1),
    row("credit", "completed", 0.2),
    row("credit", "pending", 700),
    row("credit", "rejected", 800),
    row("debit", "completed", 1000),
    row("debit", "approved", 200),
    row("debit", "pending", 900),
    row("debit", "rejected", 950),
    // a refunded inbox rental: the debit is marked refunded and credited back
    row("debit", "refunded", 300),
    row("credit", "completed", 300)
  ]);
  assert.deepEqual(totals, { moneyIn: 5300.3, moneyOut: 1500, pending: 2, count: 11 });
});

test("member-supplied images and extra profile fields are handled safely", () => {
  assert.equal(safeImageSrc("data:image/png;base64,AAAA"), "data:image/png;base64,AAAA");
  assert.equal(safeImageSrc("https://example.com/a.jpg"), "https://example.com/a.jpg");
  for (const bad of ["javascript:alert(1)", "http://example.com/a.jpg", "data:text/html,x", "a.jpg", "", null]) {
    assert.equal(safeImageSrc(bad), "", String(bad));
  }
  assert.deepEqual(extraFields({ ...ada, password: "x", passwordHash: "y", apiToken: "z", lga: "Oredo", bvnChecked: true }),
    [["bvnChecked", true], ["lga", "Oredo"]]);
});

test("exported cells are quoted and cannot be read as spreadsheet formulas", () => {
  assert.equal(csvCell('Ada "The Great" Obi'), '"Ada ""The Great"" Obi"');
  for (const formula of ["=1+1", "+234", "-cmd", "@SUM(A1)"]) assert.equal(csvCell(formula), `"'${formula}"`);
  assert.equal(csvCell(-50), '"-50"');
  assert.equal(csvCell(undefined), '""');
});
