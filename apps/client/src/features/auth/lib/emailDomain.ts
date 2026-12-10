export const ALLOWED_EMAIL_DOMAINS = new Set([
  // Gmail
  "gmail.com",
  "googlemail.com",
  // Proton
  "proton.me",
  "protonmail.com",
  "protonmail.ch",
  "pm.me",
  // Hotmail
  "hotmail.com",
  "hotmail.com.br",
  "hotmail.co.uk",
  "hotmail.fr",
  "hotmail.es",
  "hotmail.de",
  "hotmail.it",
  // Outlook
  "outlook.com",
  "outlook.com.br",
  "outlook.pt",
  "outlook.es",
  "outlook.fr",
  "outlook.de",
  "outlook.it",
  "outlook.co.uk",
]);

export function isAllowedEmailDomain(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at <= 0) return false;
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase();
  return ALLOWED_EMAIL_DOMAINS.has(domain);
}
