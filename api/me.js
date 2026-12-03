import { who, json, storageProblem, route } from './_lib.js';

function GET(request) {
  return json({ name: who(request), problem: storageProblem() });
}

export default route({ GET });
