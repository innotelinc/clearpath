/**
 * The print-and-mail service in use. Lob comes first, so an install that has a
 * LOB_API_KEY keeps working exactly as before.
 */
import * as lob from "./lob.js";
import * as mailman from "./mailmanapi.js";

const NAMES = { lob: "Lob", mailmanapi: "MailmanAPI" };
export const providerName = (id) => NAMES[id] || id;

const off = { id: "", configured: false, mode: "off", createCertifiedLetter: null };
export const printMail = lob.lobConfigured
  ? { id: "lob", configured: true, mode: lob.lobMode, createCertifiedLetter: lob.createCertifiedLetter }
  : mailman.mailmanConfigured
    ? { id: "mailmanapi", configured: true, mode: mailman.mailmanMode, createCertifiedLetter: mailman.createCertifiedLetter }
    : off;
printMail.name = providerName(printMail.id) || "Print and mail";
