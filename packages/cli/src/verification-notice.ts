export function verificationNotice(reason?: string): string | undefined {
  if (reason === 'verification_failed') return 'verification_failed — verification failed. Review the command output.'
  if (reason === 'completed_unverified') return 'completed_unverified — no successful check confirmed the final changes.'
  return undefined
}
