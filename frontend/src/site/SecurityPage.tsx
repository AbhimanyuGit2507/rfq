import React from 'react';
import { Document, Part } from './Document';

/** Every sentence here describes something in the code. Change them together. */
export function SecurityPage() {
  return (
    <Document
      title="Your prices and customers stay yours"
      intro="Counterdesk holds what a supplier guards most: costs, margins and who buys what. This is how it is kept, what leaves it, and what we do not have yet."
    >
      <Part title="Your data is isolated from other customers">
        <p>The database itself checks which company a record belongs to, every time one is read or written. A check forgotten somewhere in our program does not open your records to another company.</p>
        <p>What Counterdesk learns from your quotes stays in your company and is not used for anybody else. You can look at every line it learned from, download them, delete one or all of them, and switch learning off for one customer or altogether.</p>
      </Part>
      <Part title="Roles and permissions">
        <p>Reps, managers and admins each see and change what their work needs. Managers approve quotes below the margin you set, or above the total you set. A fourth role can look and change nothing.</p>
        <p>An admin invites people, takes an invitation back, and blocks somebody who leaves. A block ends their open sign-ins within a minute, and their work goes to a colleague first.</p>
        <p>Everyone can turn on two-factor authentication with an authenticator app, and an admin can require it for the whole company. Turning it on asks for your password. People can sign in with a Google or Microsoft account instead of a password, and two-factor authentication still applies if it is on. We get your name and email address from them, and no access to mail or files. A company cannot yet require this for everyone, and SAML is not available. A sign-in ends after seven days at most. Sign-ins, approvals, sent quotes and changed settings are logged with the name and the time.</p>
      </Part>
      <Part title="What we can see of your company">
        <p>To run the service, the people at Counterdesk see your company’s name, plan, how many requests came in, what failed, when it was last used, and the names and work emails of your team. The panel they use has no requests, quotes, customers or prices in it. Reading those would take access to the database, which only whoever looks after the servers has.</p>
        <p>They can send somebody a link to choose a new password, which only goes to that person’s own email, and reset two-factor authentication after a lost phone. That person is told, and your own log shows it. They always sign in with two-factor authentication themselves, and what they do is written to a log they cannot change.</p>
      </Part>
      <Part title="Your invoices, bills and orders">
        <p>Counterdesk reads these from your ERP only after an admin turns on exception reports. Managers and admins see the reports. A rep sees only the exceptions a manager assigns to them. Fixed rules do the comparing, without AI. When you turn the reports off, the copy and the exceptions are deleted.</p>
        <p>An admin can also check the connection. The result has counts, response times and monthly totals of invoices and bills in it, without names or single prices, and is deleted with the copy.</p>
      </Part>
      <Part title="Passwords and encryption">
        <p>Passwords are stored as Argon2id hashes, so nobody can read them, including us. The keys to your mailbox and your ERP are encrypted with AES-256.</p>
      </Part>
      <Part title="What is shared with AI providers">
        <p>
          To read a request, Counterdesk sends the email and its attachments to an AI provider, with the items of yours that a line may mean. The same goes for suppliers’ answers. When you ask the built-in assistant something, or let it draft a message, it also sends the records needed for that. It looks up only what your own role can see.
        </p>
        <p>The assistant cannot change anything by itself. It shows you the old and the new value, and you confirm. It cannot approve or send a quote, or change prices and rights. Your conversations with it are yours: colleagues do not see them, and you can delete them.</p>
        <p>AI never sets a price or a total. Those are calculated from your price lists and rules. Before a pilot starts we tell you which provider it is and on what terms.</p>
      </Part>
      <Part title="Mail and files from strangers">
        <p>Anybody can write to a quoting address. When the mail server could not confirm the sender of an email, the request says so, and it is never filed as an order without a person. Attachments are opened in a separate part of the system that has no access to your records, and a web page in an attachment is never opened in your browser.</p>
      </Part>
      <Part title="What your buyers can open">
        <p>A quote link opens that one quote and nothing else. It stops working after its end date, and search engines are told to leave it out.</p>
      </Part>
      <Part title="Data export and deletion">
        <p>An admin can download your requests, quotes, orders, items, customers, prices, people and the log as spreadsheets, together with the original files. Left out are the copy of your ERP’s invoices, bills and orders, which you have there, and each person’s own conversations with the assistant.</p>
        <p>An admin can also delete the whole workspace. Everyone in it sees a notice for seven days and any admin can stop it. After that it is removed. Backups hold it until they expire.</p>
        <p>Until then your emails, requests and quotes stay. The raw answers of the AI provider are deleted after 90 days, and the list of calls to it, with their time and cost, after 13 months.</p>
      </Part>
      <Part title="What we do not have yet">
        <p>
          There is no SOC 2 report and no test by an outside security firm so far. If your company needs either one,{' '}
          <a href="/#pilot" className="link underline">
            tell us
          </a>{' '}
          before a pilot, so that nobody is surprised later.
        </p>
      </Part>
    </Document>
  );
}
