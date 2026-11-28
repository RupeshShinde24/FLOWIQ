import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  fallbackTitle?: string;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: '',
  };

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error.message || 'Unexpected rendering error',
    };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error('Dashboard ErrorBoundary caught an error:', error, errorInfo);
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, errorMessage: '' });
    this.props.onReset?.();
  };

  public render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="error-banner" role="alert" style={{ margin: '8px', padding: '12px' }}>
          <div style={{ fontWeight: 700, marginBottom: '4px' }}>
            {this.props.fallbackTitle ?? 'Panel Rendering Error'}
          </div>
          <div style={{ fontSize: '0.78rem', opacity: 0.9, marginBottom: '8px' }}>
            {this.state.errorMessage}
          </div>
          <button
            type="button"
            onClick={this.handleRetry}
            style={{
              backgroundColor: 'var(--bg-panel)',
              color: 'var(--text-main)',
              border: '1px solid var(--border-color)',
              borderRadius: '4px',
              padding: '4px 10px',
              fontSize: '0.75rem',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Reload Panel
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}