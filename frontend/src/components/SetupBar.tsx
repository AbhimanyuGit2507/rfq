import React, { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { rememberedStep, rememberStep, useSetup } from '../lib/setup';
import { HexMark } from './HexMark';

/** Keeps the way back, and says when the step is done, for whoever left the Setup page to do one. */
export function SetupBar() {
  const { pathname } = useLocation();
  // Setup says it all itself, and whoever goes to Today has left it.
  const isOver = pathname === '/onboarding' || pathname === '/today';
  useEffect(() => {
    if (isOver) rememberStep(null);
  }, [isOver]);
  const step = rememberedStep();
  return step && !isOver ? <Bar key={step} id={step} /> : null;
}

function Bar({ id }: { id: string }) {
  const { steps, extras, next } = useSetup({ watch: true });
  const step = [...steps, ...extras].find((s) => s.id === id);
  const [closed, setClosed] = useState(false);
  if (!step || closed) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-2 border-b sm:gap-x-4 border-blue-200 bg-blue-50 px-4 py-2 text-sm">
      <HexMark state={step.done ? 'settled' : 'open'} className="h-5 w-5 shrink-0" label={step.done ? 'Done' : 'To do'} />
      <span className="mr-auto">
        <span className="font-semibold">{step.title}</span> {step.done ? 'is done.' : ''}
      </span>
      {step.done && next && (
        <Link to={next.to} className="btn btn-primary" onClick={() => rememberStep(next.id)}>
          Next: {next.title.charAt(0).toLowerCase() + next.title.slice(1)}
        </Link>
      )}
      <Link to="/onboarding" className={step.done && next ? 'btn hidden sm:inline-flex' : 'btn'}>
        Back to setup
      </Link>
      <button type="button" className="btn btn-quiet" onClick={() => {
          rememberStep(null);
          setClosed(true);
        }}>
        Close
      </button>
    </div>
  );
}
