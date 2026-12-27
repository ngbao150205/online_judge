import type { Prisma } from '@prisma/client';

export async function recordFinalizedAttempt(tx: Prisma.TransactionClient, submission: {
    id: string;
    userId: string;
    problemId: string;
}, accepted: boolean): Promise<void> {
    const { userId, problemId } = submission;
    const links = await tx.roadmapProblem.findMany({ where: { problemId }, orderBy: { roadmapId: 'asc' } });
    for (const { roadmapId } of links) {
        const where = { userId_roadmapId_problemId: { userId, roadmapId, problemId } };
        await tx.roadmapProgress.upsert({
            where,
            update: { attemptCount: { increment: 1 } },
            create: { userId, roadmapId, problemId, isSolved: false, attemptCount: 1 },
        });
        if (!accepted) continue;

        const select = { id: true, createdAt: true } as const;
        const acceptedOnly = { userId, problemId, status: 'ACCEPTED' as const };
        const first = await tx.submission.findFirst({
            where: acceptedOnly, select, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });
        const last = await tx.submission.findFirst({
            where: acceptedOnly, select, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });
        if (!first || !last) throw new Error(`Accepted submission not found: ${submission.id}`);
        await tx.roadmapProgress.update({
            where,
            data: { isSolved: true, solvedAt: first.createdAt, lastSubmissionId: last.id },
        });
    }
}
