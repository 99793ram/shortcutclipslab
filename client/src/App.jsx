import { Routes, Route, Link } from 'react-router-dom';
import Home from './pages/Home.jsx';
import Job from './pages/Job.jsx';
import Editor from './pages/Editor.jsx';

export default function App() {
  return (
    <div className="app-shell">
      <header className="topbar">
        <Link to="/" className="brand">
          LocalClip
        </Link>
      </header>
      <main className="main">
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/jobs/:id" element={<Job />} />
          <Route path="/jobs/:id/edit/:clipId" element={<Editor />} />
        </Routes>
      </main>
    </div>
  );
}
