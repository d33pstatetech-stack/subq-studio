import { StrictMode, Component, type ErrorInfo, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter'
import '@fontsource-variable/jetbrains-mono'
import './index.css'
import App from './App'

/** A render error must not blank the app with no way back. */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) { return { error } }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('subq studio render error', error, info.componentStack)
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="grid min-h-dvh place-items-center bg-s0 p-6">
        <div className="panel flex max-w-md flex-col gap-3 p-5 text-center">
          <h1 className="text-h3 font-bold text-t1">Something went wrong</h1>
          <p className="text-fine text-t2 break-words">{this.state.error.message}</p>
          <div className="flex justify-center gap-2">
            <button type="button" onClick={() => this.setState({ error: null })}
              className="h-10 rounded-xl border border-line bg-s2 px-4 text-fine font-semibold text-t1 hover:bg-s3">
              Try again
            </button>
            <button type="button" onClick={() => window.location.assign('/')}
              className="h-10 rounded-xl bg-accent-fill px-4 text-fine font-semibold text-white hover:bg-accent-deep">
              Reload studio
            </button>
          </div>
        </div>
      </div>
    )
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
