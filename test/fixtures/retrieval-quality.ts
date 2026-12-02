/**
 * A small, crafted retrieval-quality fixture (used by test/retrieval-index.test.ts).
 *
 * It is deliberately built to have the two failure modes the proposal describes, so it shows
 * what fusion is for; it is NOT a benchmark, and its numbers say nothing about real corpora.
 *
 *  - `embed` is a fake "semantic" model: one dimension per concept, so a paraphrase ("money back")
 *    lands near its topic ("refunds") without sharing a word, while an identifier ("ERR-4012")
 *    means nothing to it. Dense search is good at the first kind of question and blind to the second.
 *  - BM25 is the reverse: exact codes match exactly, a paraphrase shares no word with its answer
 *    (and very common words match the wrong documents).
 */

export const DOCS: Record<string, string> = {
  refunds: "Refunds. Reimbursement for a cancelled order returns to the original payment method within five business days.",
  declined: "Error ERR-4012 means your bank declined the card. Try another card.",
  login: "If you cannot sign in, reset your password from the account page.",
  parcel: "Parcels ship within two days and the courier emails a tracking number such as TRK-9921.",
  invoices: "Invoices and receipts are emailed on the first of the month; add your tax ID to the bill.",
  privacy: "To delete personal data under GDPR, email the privacy team.",
  contact: "Our office is open nine to five. Get in touch any time and we will get back to you.",
  help: "Help centre: get help, find your way back to the home page, and manage my profile.",
  about: "The company was founded in 2015 and has teams in four countries.",
  notes: "Release notes: the dashboard has a new look and loads faster.",
  careers: "Careers: we are hiring engineers and designers. Join us.",
  codes: "Error codes are listed in the developer guide; codes starting ERR are explained there.",
};

export interface Query {
  query: string;
  /** The documents that answer it. */
  relevant: string[];
  /** What the query is, for reading the results. */
  kind: "paraphrase" | "identifier" | "both";
}

export const QUERIES: Query[] = [
  { query: "get my money back", relevant: ["refunds"], kind: "paraphrase" },
  { query: "reimburse me please", relevant: ["refunds"], kind: "paraphrase" },
  { query: "ERR-4012", relevant: ["declined"], kind: "identifier" },
  { query: "where is TRK-9921", relevant: ["parcel"], kind: "identifier" },
  { query: "forgot my password and cannot sign in", relevant: ["login"], kind: "both" },
  { query: "tax receipt for the month", relevant: ["invoices"], kind: "both" },
  { query: "delete my personal data GDPR", relevant: ["privacy"], kind: "both" },
];

/** Concepts, each a set of phrases. A text's vector counts how many of a concept's phrases it holds. */
const CONCEPTS: string[][] = [
  ["refund", "reimburs", "money back", "payment returned", "returned to me", "payment method"],
  ["error", "declined", "crash", "broken", "fail"],
  ["sign in", "password", "login", "log in", "account"],
  ["parcel", "ship", "courier", "package", "delivery", "tracking"],
  ["invoice", "receipt", "tax", "bill"],
  ["personal data", "gdpr", "privacy", "delete my"],
];

export function fakeVector(text: string): number[] {
  const t = text.toLowerCase();
  const v = CONCEPTS.map((phrases) => phrases.filter((p) => t.includes(p)).length * 3);
  // A shared bias, so a text with no concept is not a zero vector (and so it ranks above a text that
  // has concepts the query doesn't, for a query with none, like an identifier).
  v.push(0.5);
  return v;
}

/** Recall@k and reciprocal rank (cut at k) for one ranked list of document keys. */
export function score(ranked: string[], relevant: string[], k: number): { recall: number; rr: number } {
  const top = ranked.slice(0, k);
  const recall = relevant.filter((d) => top.includes(d)).length / relevant.length;
  const at = top.findIndex((d) => relevant.includes(d));
  return { recall, rr: at < 0 ? 0 : 1 / (at + 1) };
}
