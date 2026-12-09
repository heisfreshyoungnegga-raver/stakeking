import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { z } from "zod";
import { toast } from "sonner";
import { Eye, EyeOff, Lock } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { AuthCard } from "@/components/AuthCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { passwordStrength } from "@/lib/betting";
import { cn } from "@/lib/utils";
import { humanError } from "@/components/WalletPage";
import { COUNTRY_CODES, normalizePhone } from "@/components/PhoneVerification";

export const Route = createFileRoute("/register")({
  head: () => ({
    meta: [
      { title: "Create account — StakeKing" },
      { name: "description", content: "Register for a free StakeKing account in Ghana." },
      { property: "og:title", content: "Create account — StakeKing" },
      { property: "og:description", content: "Register for a free StakeKing account." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Register,
});

function isAdult(dob: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob.trim());
  if (!m) return false;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  const now = new Date();
  const adult = new Date(Date.UTC(d.getUTCFullYear() + 18, d.getUTCMonth(), d.getUTCDate()));
  return adult <= now && d.getUTCFullYear() > 1900;
}

const schema = z
  .object({
    fullName: z.string().trim().min(2, "Enter your full name").max(100),
    dob: z.string().refine(isAdult, "Enter your date of birth as YYYY-MM-DD — you must be 18 or older"),
    email: z.string().trim().email("Enter a valid email address").max(255),
    phone: z.string().trim().refine((v) => normalizePhone(v) !== null, "Enter a valid phone number"),
    referral: z.string().trim().max(30).optional(),
    password: z.string().min(8, "At least 8 characters").max(72),
    confirm: z.string(),
    age: z.literal(true, { errorMap: () => ({ message: "Please accept the terms" }) }),
  })
  .refine((d) => d.password === d.confirm, { message: "Passwords do not match", path: ["confirm"] });

function Register() {
  const navigate = useNavigate();
  const [f, setF] = useState({ fullName: "", dob: "", email: "", phone: "", referral: "", password: "", confirm: "", age: false });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [show, setShow] = useState(false);
  const [loading, setLoading] = useState(false);
  // Country selector (Prince, 2026-12-07): Nigerians could not sign
  // up at all — the field was locked to +233. The selected prefix
  // travels with the number end to end.
  const [country, setCountry] = useState<(typeof COUNTRY_CODES)[number]>(COUNTRY_CODES[0]);
  // Invite + referral links land here as ?admin_invite=<token> (from the
  // super admin) or ?ref=<code> (an admin's team referral link).
  const [invite, setInvite] = useState("");
  // Referral lock (Prince, 2026-12-06): a code that arrived on the link
  // was set by the referrer and cannot be changed or cleared in the UI.
  // A code the user types themselves stays editable.
  const [refLocked, setRefLocked] = useState(false);
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const inv = p.get("admin_invite") || "";
    if (inv) setInvite(inv);
    const ref = p.get("ref") || "";
    if (ref) { setF((prev) => ({ ...prev, referral: ref.toUpperCase() })); setRefLocked(true); }
  }, []);
  const strength = passwordStrength(f.password);
  const set = (k: keyof typeof f, v: string | boolean) => setF((p) => ({ ...p, [k]: v }));
  // Date of birth as Day / Month / Year dropdowns (Prince, 2026-12-09):
  // the raw text box let users type bare digits ("20062511") with no
  // formatting or guidance. The three selects compose the same
  // YYYY-MM-DD string the form already submits — nothing downstream
  // changes. Year tops out at (current year − 18) so an under-18 date
  // can never be picked; isAdult stays as the backstop.
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const nowYear = new Date().getFullYear();
  const DOB_YEARS = Array.from({ length: 100 - 18 + 1 }, (_, i) => nowYear - 18 - i);
  const [dobDay, setDobDay] = useState("");
  const [dobMonth, setDobMonth] = useState("");
  const [dobYear, setDobYear] = useState("");
  const daysInMonth = (y: string, m: string) => (y && m ? new Date(Number(y), Number(m), 0).getDate() : 31);
  const dobDays = Array.from({ length: daysInMonth(dobYear, dobMonth) }, (_, i) => i + 1);
  const composeDob = (d: string, m: string, y: string) =>
    d && m && y ? `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}` : "";
  const pickDobDay = (d: string) => { setDobDay(d); set("dob", composeDob(d, dobMonth, dobYear)); };
  const pickDobMonth = (m: string) => {
    const max = daysInMonth(dobYear, m);
    const d = dobDay && Number(dobDay) > max ? String(max) : dobDay;
    setDobMonth(m); setDobDay(d); set("dob", composeDob(d, m, dobYear));
  };
  const pickDobYear = (y: string) => {
    const max = daysInMonth(y, dobMonth);
    const d = dobDay && Number(dobDay) > max ? String(max) : dobDay;
    setDobYear(y); setDobDay(d); set("dob", composeDob(d, dobMonth, y));
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const r = schema.safeParse(f);
    if (!r.success) {
      setErrors(Object.fromEntries(r.error.issues.map((i) => [i.path[0], i.message])));
      return;
    }
    setErrors({});
    setLoading(true);
    const phone = normalizePhone(r.data.phone) ?? "";
    const { data, error } = await supabase.auth.signUp({
      email: r.data.email,
      password: r.data.password,
      options: {
        data: { full_name: r.data.fullName, date_of_birth: r.data.dob, country: country.name, phone, referral_code: r.data.referral || "", ...(invite ? { admin_invite: invite } : {}) },
      },
    });
    setLoading(false);
    if (error) { toast.error(humanError(error.message)); return; }
    if (data.session) navigate({ to: "/sports" });
    else if (invite) { toast.success("Admin account created — the super admin will verify it, then you can log in."); navigate({ to: "/login" }); }
    else toast.success("Account created — please log in.");
  }

  const err = (k: string) => errors[k] && <p className="mt-1 text-xs text-destructive">{errors[k]}</p>;

  return (
    <AuthCard title="Create account" subtitle="Join free — deposit GHS 1, play with GHS 1">
      {invite && (
        <div className="mb-4 rounded-lg border border-gold/40 bg-gold/10 p-3 text-sm">
          <b>Admin invite.</b> You are creating an admin account for StakeKing. After you register, the super admin verifies your account — then you can log in and open the Admin Portal.
        </div>
      )}
      <form onSubmit={submit} className="space-y-4" noValidate>
        <div>
          <Label htmlFor="fullName">Full name</Label>
          <Input id="fullName" autoComplete="name" value={f.fullName} onChange={(e) => set("fullName", e.target.value)} className="mt-1.5 h-11" />
          {err("fullName")}
        </div>
        <div>
          <Label htmlFor="dob-day">Date of birth</Label>
          <div className="mt-1.5 grid grid-cols-[1fr_1.5fr_1fr] gap-2">
            <select id="dob-day" aria-label="Day of birth" autoComplete="bday-day" value={dobDay} onChange={(e) => pickDobDay(e.target.value)} className="flex h-11 w-full rounded-md border border-input bg-background px-2 text-sm">
              <option value="" disabled>Day</option>
              {dobDays.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
            <select id="dob-month" aria-label="Month of birth" autoComplete="bday-month" value={dobMonth} onChange={(e) => pickDobMonth(e.target.value)} className="flex h-11 w-full rounded-md border border-input bg-background px-2 text-sm">
              <option value="" disabled>Month</option>
              {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
            </select>
            <select id="dob-year" aria-label="Year of birth" autoComplete="bday-year" value={dobYear} onChange={(e) => pickDobYear(e.target.value)} className="flex h-11 w-full rounded-md border border-input bg-background px-2 text-sm">
              <option value="" disabled>Year</option>
              {DOB_YEARS.map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
          </div>
          {err("dob")}
        </div>
        <div>
          <Label htmlFor="email">Email address</Label>
          <Input id="email" type="email" autoComplete="email" placeholder="you@example.com" value={f.email} onChange={(e) => set("email", e.target.value)} className="mt-1.5 h-11" />
          {err("email")}
        </div>
        <div>
          <Label htmlFor="phone">Phone number</Label>
          <div className="mt-1.5 flex">
            <select aria-label="Country code" value={country.code} onChange={(e) => { const c = COUNTRY_CODES.find((x) => x.code === e.target.value) ?? COUNTRY_CODES[0]; setCountry(c); }} className="flex h-11 items-center gap-1 whitespace-nowrap rounded-l-md border border-r-0 border-input bg-muted px-2 text-sm font-semibold">
              {COUNTRY_CODES.map((c) => <option key={c.code} value={c.code}>{c.flag} {c.code}</option>)}
            </select>
            <Input id="phone" inputMode="tel" autoComplete="tel-national" placeholder={country.code === "+234" ? "803 000 0001" : "24 123 4567"} value={f.phone} onChange={(e) => set("phone", e.target.value.replace(/[^\d+]/g, ""))} className="h-11 rounded-l-none" />
          </div>
          {err("phone")}
        </div>
        {!invite && (
          <div>
            <Label htmlFor="referral">Referral code <span className="text-muted-foreground">(optional)</span></Label>
            <Input id="referral" value={f.referral} readOnly={refLocked} disabled={refLocked} aria-readonly={refLocked} onChange={(e) => set("referral", e.target.value.toUpperCase())} className="mt-1.5 h-11 uppercase" />
            {refLocked && <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground"><Lock className="h-3.5 w-3.5" /> Referral code locked — set by your referrer</p>}
          </div>
        )}
        <div>
          <Label htmlFor="password">Password</Label>
          <div className="relative mt-1.5">
            <Input id="password" type={show ? "text" : "password"} autoComplete="new-password" value={f.password} onChange={(e) => set("password", e.target.value)} className="h-11 pr-10" />
            <button type="button" aria-label={show ? "Hide password" : "Show password"} onClick={() => setShow(!show)} className="absolute inset-y-0 right-0 px-3 text-muted-foreground">
              {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
          {f.password && (
            <div className="mt-2">
              <div className="flex gap-1">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className={cn("h-1.5 flex-1 rounded-full", i < strength.score ? (strength.score <= 1 ? "bg-destructive" : strength.score === 2 ? "bg-gold" : "bg-primary") : "bg-muted")} />
                ))}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">Strength: {strength.label}</p>
            </div>
          )}
          {err("password")}
        </div>
        <div>
          <Label htmlFor="confirm">Confirm password</Label>
          <Input id="confirm" type={show ? "text" : "password"} autoComplete="new-password" value={f.confirm} onChange={(e) => set("confirm", e.target.value)} className="mt-1.5 h-11" />
          {err("confirm")}
        </div>
        <label className="flex items-start gap-2 text-sm text-muted-foreground">
          <input type="checkbox" checked={f.age} onChange={(e) => set("age", e.target.checked)} className="mt-0.5 h-4 w-4 accent-primary" />
          I accept the <Link to="/terms" className="font-semibold text-primary hover:underline">terms and conditions</Link>.
        </label>
        {err("age")}
        <Button type="submit" variant="brand" size="lg" className="w-full" disabled={loading}>
          {loading ? "Creating account…" : "Create Account"}
        </Button>
        <p className="text-center text-sm text-muted-foreground">
          Already have an account? <Link to="/login" className="font-semibold text-primary hover:underline">Log in</Link>
        </p>
      </form>
    </AuthCard>
  );
}
