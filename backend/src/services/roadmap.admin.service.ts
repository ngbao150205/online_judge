import { AppError } from '../errors/app-error.js';
import prisma from '../config/db.js';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
interface CreateRoadmapInput {
    title: string;
    description?: string;
    problems?: {
        problemId: string;
        orderIndex?: number;
    }[];
}
interface UpdateRoadmapInput {
    title?: string;
    description?: string;
    isActive?: boolean;
    problems?: {
        problemId: string;
        orderIndex?: number;
    }[];
}
export async function getAllRoadmapsAdminService() {
    return await prisma.roadmap.findMany({
        where: { deletedAt: null },
        orderBy: { createdAt: 'desc' },
        include: {
            problems: { orderBy: { orderIndex: 'asc' } },
        },
    });
}
async function lockProblems(tx: Prisma.TransactionClient, problemIds: string[]) {
    const ids = [...new Set(problemIds)].sort();
    if (ids.length) {
        await tx.$queryRaw(Prisma.sql`SELECT id FROM problems WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`);
    }
}

class RetryRoadmapLockSet extends Error {}

async function lockRoadmapAfterProblems(tx: Prisma.TransactionClient, roadmapId: string, requestedProblemIds: string[] = []) {
    const before = await tx.roadmapProblem.findMany({ where: { roadmapId }, select: { problemId: true } });
    const lockedProblemIds = [...new Set([...before.map(row => row.problemId), ...requestedProblemIds])].sort();
    await lockProblems(tx, lockedProblemIds);
    const [roadmap] = await tx.$queryRaw<Array<{ id: string; deletedAt: Date | null }>>(Prisma.sql`
        SELECT id, "deletedAt" FROM roadmaps WHERE id = ${roadmapId}::uuid FOR UPDATE`);
    if (!roadmap || roadmap.deletedAt) return null;
    const after = await tx.roadmapProblem.findMany({ where: { roadmapId }, select: { problemId: true } });
    if (after.some(row => !lockedProblemIds.includes(row.problemId))) throw new RetryRoadmapLockSet();
    return roadmap;
}

export async function createRoadmapAdminService(data: CreateRoadmapInput, client: PrismaClient = prisma) {
    const problemList = Array.isArray(data.problems) ? data.problems : [];
    return client.$transaction(async tx => {
        await lockProblems(tx, problemList.map(problem => problem.problemId));
        return tx.roadmap.create({
            data: {
                title: data.title,
                description: data.description,
                problems: {
                    create: problemList.map((p, index) => ({
                        problemId: p.problemId,
                        orderIndex: p.orderIndex ?? index + 1,
                    })),
                },
            },
            include: {
                problems: {
                    orderBy: { orderIndex: 'asc' },
                    include: { problem: { select: { id: true, title: true, difficulty: true } } },
                },
            },
        });
    });
}
export async function updateRoadmapAdminService(roadmapId: string, data: UpdateRoadmapInput, client: PrismaClient = prisma) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await client.$transaction(async (tx) => {
        const requestedProblemIds = data.problems?.map(problem => problem.problemId) ?? [];
        const roadmap = await lockRoadmapAfterProblems(tx, roadmapId, requestedProblemIds);
        if (!roadmap) throw new AppError(404, 'Lộ trình không tồn tại', 'ROADMAP_NOT_FOUND');
        await tx.roadmap.update({
            where: { id: roadmapId },
            data: {
                ...(data.title !== undefined && { title: data.title }),
                ...(data.description !== undefined && { description: data.description }),
                ...(data.isActive !== undefined && { isActive: data.isActive }),
            },
        });
        if (data.problems && Array.isArray(data.problems)) {
            await tx.roadmapProblem.deleteMany({ where: { roadmapId } });
            if (data.problems.length > 0) {
                await tx.roadmapProblem.createMany({
                    data: data.problems.map((p, index) => ({
                        roadmapId,
                        problemId: p.problemId,
                        orderIndex: p.orderIndex ?? index + 1,
                    })),
                });
            }
        }
        return tx.roadmap.findUnique({
            where: { id: roadmapId },
            include: {
                problems: {
                    orderBy: { orderIndex: 'asc' },
                    include: { problem: { select: { id: true, title: true, difficulty: true } } },
                },
            },
        });
        });
      } catch (error) {
        if (error instanceof RetryRoadmapLockSet && attempt < 3) continue;
        if (error instanceof RetryRoadmapLockSet) throw new AppError(409, 'Lộ trình đang được cập nhật đồng thời; hãy thử lại', 'ROADMAP_MEMBERSHIP_CONFLICT');
        throw error;
      }
    }
    throw new AppError(409, 'Lộ trình đang được cập nhật đồng thời; hãy thử lại', 'ROADMAP_MEMBERSHIP_CONFLICT');
}
export async function deleteRoadmapAdminService(roadmapId: string, client: PrismaClient = prisma) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await client.$transaction(async tx => {
            const roadmap = await lockRoadmapAfterProblems(tx, roadmapId);
            if (!roadmap) throw new AppError(404, 'Lộ trình không tồn tại', 'ROADMAP_NOT_FOUND');
            await tx.roadmap.update({ where: { id: roadmapId }, data: { deletedAt: new Date(), isActive: false } });
        });
        return;
      } catch (error) {
        if (error instanceof RetryRoadmapLockSet && attempt < 3) continue;
        if (error instanceof RetryRoadmapLockSet) throw new AppError(409, 'Lộ trình đang được cập nhật đồng thời; hãy thử lại', 'ROADMAP_MEMBERSHIP_CONFLICT');
        throw error;
      }
    }
}
