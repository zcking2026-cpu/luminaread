import { createRoot } from 'react-dom/client';
import { StudyApp } from './components/StudyApp';
import './styles/study.css';

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(<StudyApp />);
}
