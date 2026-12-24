import { Component, Suspense } from "react";

// Catches failed React.lazy chunk imports so a flaky connection or deploy
// turnover does not blank the rest of the page. React.lazy caches rejected
// promises, so recovery reloads the page.
export default class LazyChunkBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      if (this.props.errorFallback) {
        return this.props.errorFallback;
      }
      return (
        <div className="community-loading" role="alert">
          <p>{this.props.errorMessage || "Couldn't load this section."}</p>
          <button type="button" onClick={() => window.location.reload()}>Reload</button>
        </div>
      );
    }

    return <Suspense fallback={this.props.fallback}>{this.props.children}</Suspense>;
  }
}
