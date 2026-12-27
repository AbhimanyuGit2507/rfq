import React, { useState } from 'react';
import { apiFetch, ApiError } from '../api/client';
import { PublicNotice } from '../components/PublicPage';
import { usePageTitle } from '../components/ui';

/** The key stands behind the #, so that it reaches no server log. The button does it, because mail scanners open links. */
function OneClick({ title, text, action, path, done }: { title: string; text: string; action: string; path: (key: string) => [string, object?]; done: { title: string; text: string } }) {
  const [key] = useState(() => window.location.hash.slice(1));
  const [state, setState] = useState<'ready' | 'busy' | 'done'>('ready');
  const [problem, setProblem] = useState<string | null>(null);
  usePageTitle(state === 'done' ? done.title : title);

  if (!/^[0-9a-f-]{36,64}$/.test(key)) {
    return <PublicNotice title="This link is not complete" text="It may have been cut off when it was copied. Open it from the email again." />;
  }
  if (state === 'done') {
    return (
      <PublicNotice {...done}>
        <a href="/" className="btn mt-6">
          Go to the home page
        </a>
      </PublicNotice>
    );
  }
  const go = async () => {
    setState('busy');
    setProblem(null);
    const [url, body] = path(key);
    try {
      await apiFetch(url, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
      setState('done');
    } catch (err) {
      setState('ready');
      setProblem(err instanceof ApiError && err.status < 500 ? err.message : 'That did not go through. Please try again in a minute.');
    }
  };
  return (
    <PublicNotice title={title} text={text}>
      {problem && (
        <p role="alert" className="mt-4 rounded-lg bg-red-50 px-4 py-2.5 font-medium text-red-800">
          {problem}
        </p>
      )}
      <button type="button" className="btn btn-primary mt-6" disabled={state === 'busy'} onClick={() => void go()}>
        {action}
      </button>
    </PublicNotice>
  );
}

export function ConfirmUpdatesPage() {
  return (
    <OneClick
      title="Get product updates"
      text="We will email you about new features and changes in Counterdesk. Every email has a link to stop them."
      action="Confirm"
      path={(token) => ['/v1/updates/confirm', { token }]}
      done={{ title: 'You will get product updates', text: 'There is nothing else to do.' }}
    />
  );
}

export function LeaveUpdatesPage() {
  return (
    <OneClick
      title="Stop product updates"
      text="You will get no more emails about new features. Emails about your account and your work are not affected."
      action="Stop the emails"
      path={(key) => [`/v1/updates/leave/${key}`]}
      done={{ title: 'You get no more product updates', text: 'You can ask for them again on our website at any time.' }}
    />
  );
}
