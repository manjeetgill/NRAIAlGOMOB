import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { keptCookiePairs, splitSetCookies } from "../../packages/shared/src/utils/index.ts";

const root = resolve(__dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

const unlock = read("apps/mobile/src/utils/deviceUnlock.ts");
const client = read("packages/shared/src/api/client.ts");
const apiClient = read("apps/mobile/src/utils/apiClient.ts");
const unlockScreen = read("apps/mobile/app/unlock.tsx");
const loginScreen = read("apps/mobile/app/login.tsx");
const entry = read("apps/mobile/app/index.tsx");
const layout = read("apps/mobile/app/_layout.tsx");
const links = read("apps/mobile/src/utils/deepLinking.ts");
const more = read("apps/mobile/app/(tabs)/more.tsx");

const SESSION = "__Host-nraialgo_python_session";
const MFA = "__Host-nraialgo_python_mfa";
const KEPT = [SESSION, MFA];

/**
 * Password once a day, fingerprint after that.
 *
 * Identity on myalgodesk.in is one host-only session cookie, and React Native keeps that cookie in memory,
 * so killing the app used to cost a fresh password and authenticator code every time. The fix stores the
 * cookie in Keystore-backed secure storage and replays it only after the platform's own biometric prompt
 * passes — which makes the stored string worthless without the finger, and the finger worthless without a
 * session the server still honours. These tests hold both halves: which cookies may be replayed, and which
 * screen is allowed to ask for them.
 */

describe("Only the site's own session is worth replaying", () => {
  it("keeps the host session cookie and drops everything else", () => {
    const header = `${SESSION}=abc123; Path=/; HttpOnly, _ga=GA1.1.x; Path=/, ${MFA}=mfa9; Max-Age=30`;
    expect(keptCookiePairs([header], KEPT)).toEqual([`${SESSION}=abc123`, `${MFA}=mfa9`]);
  });

  it("splits a comma-joined set-cookie list on the cookie boundary, not the expiry comma", () => {
    const joined =
      `${SESSION}=a; Expires=Thu, 27 Nov 2026 04:00:00 GMT; Path=/, ${MFA}=b; Path=/`;
    const parts = splitSetCookies([joined]);
    expect(parts).toHaveLength(2);
    expect(parts[0].startsWith(`${SESSION}=a;`)).toBe(true);
    // The naive split the comment forbids would leave "27 Nov 2026 04:00:00 GMT; Path=/" as its own entry.
    expect(parts.every((part) => /=/.test(part) && !part.startsWith("27"))).toBe(true);
    expect(keptCookiePairs([joined], KEPT)).toEqual([`${SESSION}=a`, `${MFA}=b`]);
  });

  it("treats an emptied session cookie as a sign-out and keeps nothing", () => {
    expect(keptCookiePairs([`${SESSION}=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/`], KEPT)).toEqual([]);
    expect(keptCookiePairs([`${MFA}=b; Path=/`, `${SESSION}=`], KEPT)).toEqual([]);
  });
});

describe("The stored session is released only by the phone", () => {
  it("imports the biometric module lazily so a build without it cannot red-screen the app", () => {
    expect(unlock).toContain('await import("expo-local-authentication")');
    expect(unlock).not.toMatch(/^import \* as LocalAuthentication/m);
  });

  it("keeps the session alive only for the IST day it was earned", () => {
    expect(unlock).toMatch(/formatISTDate/);
    expect(unlock).toMatch(/account\.day !== today\(\)/);
    expect(unlock).toContain("await clearSession()");
  });

  it("sends the stored cookie only after a biometric has passed in this run", () => {
    expect(unlock).toMatch(/export async function cookieHeader\(\)[\s\S]*?if \(!unlockedThisRun\) return null/);
    expect(unlock).toMatch(/export async function storeCookies\([\s\S]*?if \(!captureArmed && !unlockedThisRun\) return/);
  });

  it("never stores the password, only the session it earned", () => {
    const writes = unlock.match(/SecureStore\.setItemAsync\((\w+)/g) ?? [];
    expect(writes.sort()).toEqual(["SecureStore.setItemAsync(ACCOUNT_KEY", "SecureStore.setItemAsync(SESSION_KEY"]);
    expect(unlock).toContain("export async function saveAccount(email: string)");
  });
});

describe("The API client carries the session the phone released", () => {
  it("asks the host app for the cookie header and hands back every Set-Cookie", () => {
    expect(client).toContain("getCookieHeader?: () => Promise<string | null>");
    expect(client).toContain("storeCookies?: (values: string[]) => Promise<void>");
    expect(client).toMatch(/\.\.\.\(cookieHeader \? \{ Cookie: cookieHeader \} : \{\}\)/);
    expect(client).toMatch(/config\.storeCookies\(cookies\)/);
  });

  it("is wired on the phone and left alone on web, where the browser owns cookies", () => {
    expect(apiClient).toContain("getCookieHeader: cookieHeader");
    expect(apiClient).toContain("storeCookies,");
    expect(client).not.toMatch(/document\.cookie/);
  });

  it("separates a server refusal from an unreachable server, because only one ends the session", () => {
    expect(apiClient).toMatch(/export type SessionCheck = "ok" \| "refused" \| "unreachable"/);
    expect(apiClient).toMatch(/status === 401 \|\| status === 403 \? "refused" : "unreachable"/);
    // The cold-boot probe keeps its own rules: a refusal wipes the saved account, a timeout does not.
    expect(apiClient).toContain("const refused = status === 401 || status === 403");
  });
});

describe("Cold start asks the finger before the password", () => {
  it("routes a phone holding today's session to the unlock screen", () => {
    expect(entry).toContain("unlockPlan()");
    expect(entry).toMatch(/if \(plan\.canUnlock\) return <Redirect href="\/unlock" \/>/);
    // The hydrated user record is what this phone last believed, not proof of a session, so it must not
    // outrank the unlock gate.
    expect(entry.indexOf("if (plan.canUnlock)")).toBeLessThan(entry.indexOf("isAuthenticated ?"));
  });

  it("carries the reason a stored session stopped working onto the password screen", () => {
    // Without this the trader reaches a bare password form on the morning after, and the sentence that
    // explains why the finger is gone never renders.
    expect(entry).toMatch(/if \(plan\.reason\) return <Redirect href=\{`\/login\?reason=\$\{plan\.reason\}`\} \/>/);
    expect(entry.indexOf("if (plan.reason)")).toBeLessThan(entry.indexOf("isAuthenticated ?"));
  });

  it("does not probe the server while an unlock is pending", () => {
    expect(layout).toMatch(/unlockPlan\(\)/);
    expect(layout).toMatch(/plan\.canUnlock \? null : initializeApiClient\(\)/);
    expect(layout).toMatch(/pathname === "\/login" \|\| pathname === "\/unlock"/);
  });
});

describe("The unlock screen says the same thing the design agreed", () => {
  const strings = [
    "Unlock",
    "Unlock with ${UNLOCK_LABEL}",
    "signed in with password today at",
    "Use password instead",
    "Not recognised. Nothing was opened.",
    "Unlock cancelled. The app is still locked.",
    "Five failed attempts",
    "Your password is not stored on this phone. Only the sign-in session is, and it is deleted the moment the server refuses it.",
  ];

  it.each(strings)("shows %s", (text) => {
    expect(unlockScreen).toContain(text);
  });

  it("names both biometrics instead of guessing one from hardware flags that ignore enrollment", () => {
    // supportedAuthenticationTypesAsync reports hardware features, so every face-capable phone claimed
    // "face" even with only a fingerprint enrolled. Nothing may name a single modality again.
    expect(unlock).not.toMatch(/supportedAuthenticationTypesAsync\(/);
    expect(unlockScreen).toContain('const UNLOCK_LABEL = "fingerprint or face"');
    expect(loginScreen).toContain("Use fingerprint or face on this phone until tomorrow.");
    expect(loginScreen).not.toContain("biometryLabel");
    expect(unlockScreen).not.toContain("scan-circle-outline");
  });

  it("re-checks the session with the server before opening the app", () => {
    expect(unlockScreen).toContain("markUnlocked()");
    expect(unlockScreen).toContain("await verifySession()");
    expect(unlockScreen).toContain('router.replace(passwordHref("expired"))');
    expect(unlockScreen).toMatch(/if \(check === "refused"\) \{\s*\n\s*await clearSession\(\)/);
  });

  it("never leaves the trader without a way in", () => {
    // The retry button disappears once the session is spent; the password link sits beside it, ungated.
    expect(unlockScreen).toContain("{!spent && (");
    const linkStart = unlockScreen.indexOf('<TouchableOpacity style={styles.link}');
    expect(unlockScreen.slice(linkStart - 40, linkStart)).toMatch(/\n {6}$/);
    expect(unlockScreen).toContain("Use password instead");
  });
});

describe("The password screen hands the day over to the finger", () => {
  it("captures only the cookie this sign-in earns", () => {
    expect(loginScreen).toMatch(/armCookieCapture\(\);[\s\S]*?finally \{\s*\n\s*disarmCookieCapture\(\)/);
  });

  it("remembers the account for the unlock screen after the server proves the session", () => {
    expect(loginScreen).toMatch(/markUnlocked\(\);\s*\n\s*await saveAccount\(email\.trim\(\)\)/);
  });

  it("prefills the email and explains why the password came back", () => {
    expect(loginScreen).toContain("readAccount()");
    for (const reason of [
      "It is a new day, so the password is asked for again; one-tap unlock comes back after this sign-in.",
      "This phone's sign-in expired. Enter your password to continue.",
      "This phone has no fingerprint or face set up, so the password is asked for each time.",
      "Use fingerprint or face on this phone until tomorrow",
    ]) {
      expect(loginScreen).toContain(reason);
    }
  });

  it("names the switch when the finger was turned down, instead of looking like a plain sign-in", () => {
    // One unticked box stores an opt-out that outlives days; with no sentence the phone shows the same
    // password form every cold start and the trader has no way to know why the finger never returns.
    expect(loginScreen).toContain(
      'One-tap unlock is off for this phone. Tick "Use fingerprint or face on this phone until tomorrow" to turn it back on after sign-in.',
    );
    expect(unlock).toMatch(/return \{ canUnlock: false, account, reason: biometry\.available \? "opted_out" : "no_biometry" \}/);
    // The sentence is not tied to the ?reason= route: the stored opt-out alone must render it, through the
    // same switch the trader is looking at, so ticking the box removes it instead of contradicting it.
    expect(loginScreen).toMatch(/!keepBiometry && canBiometry \? reasonSentence\("opted_out"\) : null/);
    expect(loginScreen).toMatch(/reason === "opted_out" && keepBiometry/);
    // The switch can change while the sentence is on screen: unticking must swap in the opt-out note.
    expect(loginScreen).toMatch(/contradicted \? null : reasonSentence\(reason\)/);
    // A new-day sentence promises the finger back, so it must not outlive an unticked box either.
    expect(loginScreen).toMatch(/reason === "new_day" && !keepBiometry/);
    // The choice must not outrank the session purge: an old session or a phone without biometrics is
    // dropped even when opted out.
    const optOutBranch = unlock.match(/if \(optedOut\) \{([\s\S]*?)\n {4}\}/)?.[1] ?? "";
    expect(optOutBranch).toContain("if (account.day !== today() || !biometry.available) await clearSession();");
  });

  it("says when the saved session is gone, rather than silently asking for the password", () => {
    expect(loginScreen).toContain(
      "This phone no longer holds its saved sign-in, so the password is asked for. Sign in with the box ticked to bring one-tap unlock back.",
    );
    expect(unlock).toMatch(/if \(!session\) \{\s*\n\s*return \{ canUnlock: false, account, reason: biometry\.available \? "no_session" : "no_biometry" \}/);
    // A phone that never stored an account still gets a bare form: there is nothing to explain yet.
    expect(unlock).toMatch(/if \(!account\) return \{ canUnlock: false, account: null, reason: null \}/);
  });

  it("decides in the order the sentences depend on, not just with the right words", () => {
    // The opt-out outranks the day, the day outranks a missing session, and a missing session outranks a
    // phone that also lost its biometric: any other order shows a sentence that is false for the state.
    // "if (account.day !== today()) {" is the standalone branch; the opted-out gate has "||" before the brace.
    const order = ["if (!account)", "if (optedOut)", "if (account.day !== today()) {", "if (!session)", "if (!biometry.available)"]
      .map((marker) => unlock.indexOf(marker));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("remembers a trader who turned the finger down", () => {
    expect(loginScreen).toContain("readOptOut()");
    expect(loginScreen).toContain("await setOptOut(!keepBiometry)");
  });

  it("renders the sentence the route carries, not just the one it was written for", () => {
    // A repeated query (reason=a&reason=b) arrives as an array, so only a single string is looked up.
    expect(loginScreen).toMatch(/const params = useLocalSearchParams<\{ reason\?: string \| string\[\] \}>/);
    expect(loginScreen).toMatch(/Array\.isArray\(params\.reason\) \? params\.reason\[0\] : params\.reason/);
    expect(loginScreen).toMatch(/\{!!notice && <Text style=\{styles\.reason\}>\{notice\}<\/Text>/);
    expect(loginScreen).toMatch(/reasonSentence\(reason\)/);
  });

  it("keeps the reason through a deep link, which used to drop every query on /login", () => {
    expect(links).toContain('"/login": (params) => `/login${params.reason ? `?reason=${encodeURIComponent(params.reason)}` : ""}`');
  });
});

describe("Sign-out ends the fingerprint's authority", () => {
  it("forgets the session and the account before returning to the password screen", () => {
    expect(more).toMatch(/await forgetDeviceUnlock\(\);\s*\n\s*router\.replace\("\/login"\)/);
  });
});
