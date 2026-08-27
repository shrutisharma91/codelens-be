import { FinalReport } from "./analysisService";

// This map will store the analysis results in memory.
// In a production app, this would be a database (e.g., Redis, PostgreSQL).
const analysisStore = new Map<string, any>();

// Track analysis timestamps for cleanup
const analysisTimestamps = new Map<string, number>();

// Cleanup old analyses (older than 24 hours)
const CLEANUP_INTERVAL = 24 * 60 * 60 * 1000; // 24 hours in milliseconds
const MAX_ANALYSES = 100; // Maximum number of analyses to keep in memory

export function getAnalysis(id: string) {
    const analysis = analysisStore.get(id);
    if (analysis) {
        // Update timestamp on access
        analysisTimestamps.set(id, Date.now());
    }
    return analysis;
}

export function setAnalysis(id: string, data: any) {
    analysisStore.set(id, data);
    analysisTimestamps.set(id, Date.now());
    
    // Cleanup if we have too many analyses
    cleanupOldAnalyses();
}

export function updateAnalysisProgress(analysisId: string, progress: number, message: string) {
    const analysis = getAnalysis(analysisId);
    if (analysis) {
        analysis.progress = progress;
        analysis.statusMessage = message;
        setAnalysis(analysisId, analysis);
    }
}

export function deleteAnalysis(id: string) {
    analysisStore.delete(id);
    analysisTimestamps.delete(id);
}

function cleanupOldAnalyses() {
    const now = Date.now();
    const analysesToDelete: string[] = [];
    
    // Check for old analyses
    for (const [id, timestamp] of analysisTimestamps.entries()) {
        if (now - timestamp > CLEANUP_INTERVAL) {
            analysesToDelete.push(id);
        }
    }
    
    // If we have too many analyses, delete the oldest ones
    if (analysisStore.size > MAX_ANALYSES) {
        const sortedAnalyses = Array.from(analysisTimestamps.entries())
            .sort(([, a], [, b]) => a - b);
        
        const excessCount = analysisStore.size - MAX_ANALYSES;
        for (let i = 0; i < excessCount; i++) {
            analysesToDelete.push(sortedAnalyses[i][0]);
        }
    }
    
    // Delete old/excess analyses
    analysesToDelete.forEach(id => {
        deleteAnalysis(id);
    });
    
    if (analysesToDelete.length > 0) {
        console.log(`🧹 Cleaned up ${analysesToDelete.length} old analyses`);
    }
}

// Export cleanup function for manual cleanup
export { cleanupOldAnalyses }; 