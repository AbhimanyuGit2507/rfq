import React from 'react';
import { COMPANY } from './company';
import { Document, Part } from './Document';

/** About the public website only. What happens in the product is agreed with each customer. */
export function PrivacyPage() {
  return (
    <Document title="Privacy on this website" intro="You can read every page here without telling us who you are. We get your details only when you send them.">
      {COMPANY.name && (
        <Part title="Who is responsible">
          <p>
            {[COMPANY.name, COMPANY.address].filter(Boolean).join(', ')}.
            {COMPANY.email && (
              <>
                {' '}
                Write to{' '}
                <a href={`mailto:${COMPANY.email}`} className="link underline">
                  {COMPANY.email}
                </a>{' '}
                with any question about your details.
              </>
            )}
          </p>
        </Part>
      )}
      <Part title="Looking around">
        <p>This site sets no cookies for visitors, has no analytics or advertising, and loads nothing from other companies. Your network address is kept for about a minute when the pilot form loads or is sent, to stop abuse of it.</p>
      </Part>
      <Part title="The line checker">
        <p>What you type into the email on the home page stays in your browser. It is not sent to us.</p>
      </Part>
      <Part title="The pilot form">
        <p>
          We get your name, company, email address, your ERP and what you write in the note. We use it to answer you and to prepare a pilot, and do
          not sell it or pass it on for others’ use. It is kept for a year at most. To have it deleted sooner, answer our email and say so.
        </p>
      </Part>
      <Part title="Product updates">
        <p>
          If you ask for updates, we keep your email address, the words you agreed to and when. We write to you only after you click the link in a
          first email. Every update has a link that stops them at once. We then keep your address only to remember that you do not want them, and an
          address that is never confirmed is deleted after 30 days. We do not track whether you open an email or click in it. To have your address
          deleted, answer any of our emails.
        </p>
      </Part>
      <Part title="Who sends our emails">
        <p>
          Emails from this site and from Counterdesk go out through an email company that works for us, such as Amazon Web Services. It gets the address
          and the text in order to deliver them. When an email cannot be delivered, or somebody marks it as spam, we are told, and keep a
          scrambled form of the address so that we do not write there again.
        </p>
      </Part>
      <Part title="When you sign in">
        <p>People who use Counterdesk at work get one cookie, which keeps them signed in. If you choose to sign in with Google or Microsoft, a second one is kept for up to ten minutes until you are back, and we store your address there and the number of your account so that we know you the next time. What the product does with your company’s data is on the{' '}
          <a href="/security" className="link underline">
            security page
          </a>
          .
        </p>
      </Part>
    </Document>
  );
}
