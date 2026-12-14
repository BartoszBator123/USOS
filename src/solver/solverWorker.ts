import { solveSchedule } from './scheduleSolver';
import { CourseData, SolverConstraints, SolverResult } from '../types/schedule';

export interface SolverWorkerRequest {
  requestId: number;
  courses: CourseData[];
  constraints: SolverConstraints;
}

export interface SolverWorkerResponse {
  requestId: number;
  result?: SolverResult;
  error?: string;
}

interface WorkerGlobalLike {
  onmessage: ((event: MessageEvent<SolverWorkerRequest>) => void) | null;
  postMessage: (message: SolverWorkerResponse) => void;
}

const workerScope = globalThis as unknown as WorkerGlobalLike;

workerScope.onmessage = (event: MessageEvent<SolverWorkerRequest>) => {
  const { requestId, courses, constraints } = event.data;
  try {
    const result = solveSchedule(courses, constraints);
    workerScope.postMessage({ requestId, result });
  } catch (err) {
    workerScope.postMessage({
      requestId,
      error: err instanceof Error ? err.message : 'Błąd obliczeń algorytmu',
    });
  }
};
