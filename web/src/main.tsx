import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import "./ui/tokens.css";
import "./ui/app.css";
import { Landing } from "./pages/Landing";
import { Privacy } from "./pages/Privacy";
import { Welcome } from "./pages/Welcome";
import { Feed } from "./pages/Feed";
import { Gym } from "./pages/Gym";
import { Settings } from "./pages/Settings";

export function navigate(to: string) {
  history.pushState(null, "", to);
  dispatchEvent(new PopStateEvent("popstate"));
  scrollTo(0, 0);
}

function usePath() {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const on = () => setPath(location.pathname);
    addEventListener("popstate", on);
    return () => removeEventListener("popstate", on);
  }, []);
  return path.replace(/\/+$/, "") || "/";
}

function App() {
  const path = usePath();
  switch (path) {
    case "/privacy": return <Privacy />;
    case "/app/welcome": return <Welcome />;
    case "/app": return <Feed />;
    case "/app/gym": return <Gym />;
    case "/app/settings": return <Settings />;
    default: return <Landing />;
  }
}

render(<App />, document.getElementById("app")!);
