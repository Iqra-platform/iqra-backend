export const checkpointFileNamePattern = /^iqra-reading-checkpoint-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.enc$/i;

export function checkpointFileName(jobId: string) {
  const name = 'iqra-reading-checkpoint-' + jobId + '.enc';
  if (!checkpointFileNamePattern.test(name)) throw new Error('Invalid checkpoint job ID');
  return name;
}
