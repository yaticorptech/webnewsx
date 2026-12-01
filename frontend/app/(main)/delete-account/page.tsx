import type { Metadata } from "next";
import Link from "next/link";
import { LegalDocument, type LegalSection } from "@/components/auth/legal/legal-document";
import { COMPANY, CONTACT } from "@/lib/company";
import { TERMS_VERSION } from "@/lib/shared/contracts";

/**
 * Public account-deletion page (owner 2026-12-01): Google Play's Data safety form needs a link that names the app, shows the
 * steps to delete an account and says what is deleted or kept. The in-app button lives in Settings → Edit profile
 * (components/settings/leave-account.tsx); people who can't sign in any more ask through Contact us.
 */
export const metadata: Metadata = {
  title: "Delete your account",
  description: `How to delete your ${COMPANY.brand} account and what happens to your data.`,
  alternates: { canonical: "/delete-account" },
};

const UPDATED = "1 December 2026";
const Contact = () => <a href={CONTACT.href}>{CONTACT.label}</a>;

const SECTIONS: LegalSection[] = [
  {
    id: "in-app",
    title: "Delete it yourself (app or website)",
    body: (
      <>
        <ol>
          <li>Open the {COMPANY.brand} app or www.webnewsx.com and sign in.</li>
          <li>
            Tap your profile photo, then <strong>Settings → Edit profile</strong> (or go straight to{" "}
            <Link href="/settings/profile">Edit profile</Link>).
          </li>
          <li>
            Scroll to the bottom and tap <strong>Delete my account</strong>.
          </li>
          <li>Type your @username to confirm, then tap Delete my account again.</li>
        </ol>
        <p>
          Your account is deleted straight away and you are signed out on every device. If you only want a break, choose{" "}
          <strong>Deactivate</strong> instead: everything is hidden until you sign in again.
        </p>
      </>
    ),
  },
  {
    id: "request",
    title: "Can't sign in? Ask us to delete it",
    body: (
      <>
        <p>
          Write to us through <Contact /> with the WhatsApp number (or email) on the account and the words &ldquo;Delete my
          account&rdquo;. We check that the request comes from the account&rsquo;s owner and delete the account within 30
          days, then confirm by reply.
        </p>
      </>
    ),
  },
  {
    id: "deleted",
    title: "What is deleted",
    body: (
      <ul>
        <li>Your profile: name, @username, bio, photo, WhatsApp number, email and password.</li>
        <li>Everything you published or saved: stories, drafts, photos, videos, comments and wishes.</li>
        <li>Your likes, saves, follows and followers, and your chat list.</li>
        <li>Your membership, Spotlight and payout records on {COMPANY.brand}.</li>
        <li>Your Press Pass and its details (legal name, date of birth, address, ID details).</li>
        <li>Connected Instagram or Facebook accounts and their access keys.</li>
        <li>Your activity records (taps, reading time, searches), sign-in history and push-notification tokens.</li>
      </ul>
    ),
  },
  {
    id: "kept",
    title: "What is kept, and for how long",
    body: (
      <>
        <ul>
          <li>
            <strong>Messages you sent</strong> stay in the other person&rsquo;s chat, shown without your name or photo.
          </li>
          <li>
            <strong>Payment records</strong> held by our payment provider, Razorpay, are kept by Razorpay for as long as Indian
            tax and banking law requires.
          </li>
          <li>
            <strong>Backups</strong> may hold copies of deleted data for up to 30 days before they are overwritten.
          </li>
          <li>
            Records we must keep to meet a legal obligation, a court or police order, or to resolve a dispute, only for as long
            as that requires.
          </li>
        </ul>
        <p>
          Posts already published on your own Instagram or Facebook stay there until you delete them in those apps. Read the
          full <Link href="/privacy">Privacy Policy</Link> for details.
        </p>
      </>
    ),
  },
];

export default function DeleteAccountPage() {
  return (
    <LegalDocument
      current="privacy"
      title="Delete your account"
      lede={`How to delete your ${COMPANY.brand} account, operated by ${COMPANY.legalName}, and what happens to your data.`}
      version={TERMS_VERSION}
      updated={UPDATED}
      summary={[
        <>
          In the app: <strong>Settings → Edit profile → Delete my account</strong>, then type your @username.
        </>,
        <>Your profile, stories, comments, messages and activity are deleted straight away.</>,
        <>Messages you sent stay in the other person&rsquo;s chat without your name; backups clear within 30 days.</>,
        <>
          Can&rsquo;t sign in? Ask through <Contact /> and we delete the account within 30 days.
        </>,
      ]}
      sections={SECTIONS}
    />
  );
}
