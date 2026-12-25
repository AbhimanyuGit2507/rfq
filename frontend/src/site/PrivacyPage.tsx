import React from 'react';
import { Document, Part } from './Document';

/** About the public website only. What happens in the product is agreed with each customer. */
export function PrivacyPage() {
  return (
    <Document title="Privacy on this website" intro="You can read every page here without telling us who you are. We get your details only when you send them.">
      <Part title="Looking around">
        <p>This site sets no cookies for visitors, has no analytics or advertising, and loads nothing from other companies. Your network address is kept for about a minute when the pilot form loads or is sent, to stop abuse of it.</p>
      </Part>
      <Part title="The line checker">
        <p>What you type into the email on the home page stays in your browser. It is not sent to us.</p>
      </Part>
      <Part title="The pilot form">
        <p>
          We get your name, company, email address, your ERP and what you write in the note. It reaches us as an email and is not stored on this site. We use it to
          answer you and to prepare a pilot, and do not pass it on. To have it deleted, answer our email and say so.
        </p>
      </Part>
      <Part title="When you sign in">
        <p>People who use Counterdesk at work get one cookie, which keeps them signed in. What the product does with your company’s data is on the{' '}
          <a href="/security" className="link underline">
            security page
          </a>
          .
        </p>
      </Part>
    </Document>
  );
}
