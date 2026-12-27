/** The buyer's name on an email is only what the sender wrote there. */
export function SenderWarning({ address }: { address: string }) {
  return (
    <p role="note" className="rounded-lg bg-amber-200 px-3 py-2 text-sm">
      <strong className="font-semibold">Check who sent this.</strong> Your mail server could not confirm that it came from {address}. Call the buyer on a number you know before you act on it.
    </p>
  );
}
