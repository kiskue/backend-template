# Security checklist

Follows the chapters of OWASP ASVS 5.0, a list of about 350 checks for web applications. Its level 2 is meant for apps with personal data or payments. Go through the last column before the first release, and again when you add something big.

| Chapter | The template does this | Check this in your project |
|---|---|---|
| V1 Encoding and sanitization | Answers are JSON. SQL goes through the ORM or uses `?` for every value, and a lint rule refuses anything else. `richText()` cleans HTML. Exports can't start formulas in Excel | In your front end, only show fields made with `richText()` as HTML. Everything else is plain text |
| V2 Validation and business logic | Every field has a type and a length, and unknown fields are refused. Prices come from the database. `idempotent: true` and locks stop double work | Rules of your business: how many, how often, in which order, up to which amount |
| V3 Web front end | Signed CSRF token, `__Host-` cookies that scripts can't read, a list of allowed websites | A Content Security Policy for your website |
| V4 API and web service | Only the expected content type and size. The same checks for sockets and requests | Nothing |
| V5 File handling | The real type is read from the contents, images are made new, names are random, files are never run, links expire. Nobody can fill the disk | Turn on ClamAV when strangers can upload documents |
| V6 Authentication | Long passwords that were not leaked, limits on guessing, two-step sign-in, links that work once, the same answer whether or not an account exists | `SIGNUP_MODE` and `MFA_REQUIRED` |
| V7 Session management | Sessions end at once after signing out, a new password or a ban. People see their devices. A stolen refresh token is noticed | `SESSION_DAYS` |
| V8 Authorization | Every endpoint says who may use it. Sensitive ones need a recent code | **Every new service method must check that the record belongs to this person**, as `documents.service.ts` does. Add a test with a second person |
| V9 Self-contained tokens | Only RS256, with issuer, audience and 10 minutes. Each request also checks the session in the database | Nothing |
| V10 OAuth and OIDC | Not used | All of it, when you add sign-in with Google or others |
| V11 Cryptography | argon2id, AES-256-GCM, HMAC-SHA-256, RSA with 3072 bits. Every key can be replaced | [Replace the keys](../runbooks/leaked-key.md#once-a-year-without-a-leak) once a year |
| V12 Secure communication | https, and TLS to MySQL and Redis on other servers, or it doesn't start. Their certificate must be the right one | Only TLS 1.2 and 1.3 in nginx, and a certificate that renews itself |
| V13 Configuration | Checked at the start. Secrets can come from files. The API docs are off on production | Firewall, SSH keys, updates of the operating system |
| V14 Data protection | `@Secret()` and `@Personal()` columns are hidden in logs and history. Answers are never cached. Pushes have nothing about the person in them. People can download and erase their data | Keep names and amounts out of the `title` and `push` of your own messages. Delete what you no longer need. Say in your privacy notice what you keep, and for how long |
| V15 Secure coding and architecture | Exact versions, new packages wait 7 days, CodeQL, serious known vulnerabilities in what runs on a server stop a release | Merge the weekly updates |
| V16 Logging and error handling | A history that can't be changed unnoticed, alerts by email, errors without details | Send the logs to another server |
| V17 WebRTC | Not used | Nothing |

Let someone else test the finished project before the first release, and after that once a year.
