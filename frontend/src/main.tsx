import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary, reportClientError } from './components/ErrorBoundary';
import './index.css';

window.addEventListener('unhandledrejection', (e) => {
  if (e.reason instanceof TypeError || e.reason instanceof ReferenceError) reportClientError(e.reason);
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);

