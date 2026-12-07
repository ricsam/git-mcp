import { Link } from "react-router-dom";

export function NotFound() {
  return (
    <div className="p-16 text-center">
      <h1 className="text-xl font-semibold">Page not found</h1>
      <p className="mt-1 text-sm text-muted">It doesn't exist, or you don't have access to it.</p>
      <Link to="/" className="mt-3 inline-block text-sm text-accent underline">
        Go to the dashboard
      </Link>
    </div>
  );
}
