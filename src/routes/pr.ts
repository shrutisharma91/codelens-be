import express, { Request, Response, Router } from 'express';
import { Octokit } from '@octokit/rest';
import { getAnalysis } from '../services/analysisStore';
import { Issue as FileIssue } from '../services/analysisService';
import { IssueAnalysis as GitHubIssueAnalysis } from '../services/issuesService';

const router: Router = express.Router();

// Rate limiting for GitHub API calls
const rateLimitMap = new Map<string, { count: number; resetTime: number }>();
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minute
const MAX_REQUESTS_PER_WINDOW = 30; // Conservative limit

interface CreatePRBody {
    analysisId: string;
    githubToken: string;
    issueIdentifier: string;
    issueType: 'code' | 'github';
    // For 'code' type, these are needed to find the specific issue
    filePath?: string;
    originalCode?: string;
}

// Rate limiting middleware
function checkRateLimit(token: string): boolean {
    const now = Date.now();
    const userLimit = rateLimitMap.get(token);
    
    if (!userLimit || now > userLimit.resetTime) {
        rateLimitMap.set(token, { count: 1, resetTime: now + RATE_LIMIT_WINDOW });
        return true;
    }
    
    if (userLimit.count >= MAX_REQUESTS_PER_WINDOW) {
        return false;
    }
    
    userLimit.count++;
    return true;
}

// Validate repository URL format and extract owner/repo
function validateRepositoryUrl(repositoryUrl: string): { owner: string; repo: string } | null {
    console.log(`🔍 Validating repository URL: "${repositoryUrl}"`);
    
    if (!repositoryUrl || typeof repositoryUrl !== 'string') {
        console.log('❌ Repository URL is empty or not a string');
        return null;
    }
    
    // Support multiple GitHub URL formats
    const patterns = [
        /github\.com\/([^\/]+)\/([^\/]+?)(?:\.git)?\/?$/,
        /github\.com\/([^\/]+)\/([^\/]+?)(?:\/.*)?$/,
        /^([^\/]+)\/([^\/]+)$/, // owner/repo format
        /^https?:\/\/github\.com\/([^\/]+)\/([^\/]+?)(?:\.git)?\/?$/,
        /^https?:\/\/github\.com\/([^\/]+)\/([^\/]+?)(?:\/.*)?$/
    ];
    
    for (let i = 0; i < patterns.length; i++) {
        const pattern = patterns[i];
        const match = repositoryUrl.match(pattern);
        if (match) {
            const owner = match[1];
            const repo = match[2].replace('.git', '');
            
            console.log(`✅ Pattern ${i + 1} matched: owner="${owner}", repo="${repo}"`);
            
            // Basic validation
            if (owner && repo && owner.length > 0 && repo.length > 0) {
                return { owner, repo };
            } else {
                console.log(`❌ Invalid owner or repo: owner="${owner}", repo="${repo}"`);
            }
        }
    }
    
    console.log('❌ No valid pattern matched');
    return null;
}

// Enhanced error handling for GitHub API calls
async function safeGitHubCall<T>(operation: () => Promise<T>, operationName: string): Promise<T> {
    try {
        return await operation();
    } catch (error: any) {
        console.error(`GitHub API error in ${operationName}:`, error);
        
        // Handle specific GitHub API errors
        if (error.status === 403) {
            throw new Error('GitHub API rate limit exceeded. Please wait a moment and try again.');
        } else if (error.status === 401) {
            throw new Error('Invalid GitHub token. Please check your authentication.');
        } else if (error.status === 404) {
            if (operationName.includes('Repo') || operationName.includes('Fork')) {
                throw new Error('Repository or resource not found. Please check the repository URL and ensure it exists.');
            }
            throw new Error('Repository or resource not found. Please check the repository URL.');
        } else if (error.status === 422) {
            throw new Error('Invalid request. The repository or branch may not exist.');
        } else if (error.status >= 500) {
            throw new Error('GitHub service is temporarily unavailable. Please try again later.');
        }
        
        // Handle specific error messages from GitHub API
        if (error.message && error.message.includes('Not Found')) {
            if (operationName.includes('Repo') || operationName.includes('Fork')) {
                throw new Error('Repository or resource not found. Please check the repository URL and ensure it exists.');
            }
            throw new Error('Repository or resource not found. Please check the repository URL.');
        }
        
        throw new Error(`GitHub API error: ${error.message || 'Unknown error'}`);
    }
}

// POST /api/pr/create - Create a Pull Request from a suggested fix
router.post('/create', async (req: Request, res: Response): Promise<void> => {
    const { analysisId, githubToken, issueIdentifier, issueType, filePath, originalCode }: CreatePRBody = req.body;

    if (!analysisId || !githubToken || !issueIdentifier || !issueType) {
        res.status(400).json({ error: 'Missing required parameters.' });
        return;
    }

    // Check rate limit
    if (!checkRateLimit(githubToken)) {
        res.status(429).json({ 
            error: 'Rate limit exceeded. Please wait a moment before trying again.',
            retryAfter: Math.ceil(RATE_LIMIT_WINDOW / 1000)
        });
        return;
    }

    try {
        const analysis = getAnalysis(analysisId);
        if (!analysis || analysis.status !== 'completed') {
            res.status(404).json({ error: 'Analysis not found or not complete.' });
            return;
        }
        
        console.log(`🔍 PR Creation Debug Info:`);
        console.log(`  - Analysis ID: ${analysisId}`);
        console.log(`  - Repository URL: ${analysis.repositoryUrl}`);
        console.log(`  - Analysis Status: ${analysis.status}`);
        
        const octokit = new Octokit({ auth: githubToken });
        
        // Validate and extract repository information
        const repoInfo = validateRepositoryUrl(analysis.repositoryUrl);
        if (!repoInfo) {
            console.log(`❌ Invalid repository URL format: ${analysis.repositoryUrl}`);
            res.status(400).json({ 
                error: 'Invalid repository URL format. Please provide a valid GitHub repository URL.',
                providedUrl: analysis.repositoryUrl,
                expectedFormat: 'https://github.com/owner/repo or owner/repo'
            });
            return;
        }
        
        const { owner: upstreamOwner, repo: repoName } = repoInfo;
        console.log(`  - Extracted Owner: ${upstreamOwner}`);
        console.log(`  - Extracted Repo: ${repoName}`);
        
        // Validate that the upstream repository exists
        console.log(`Validating upstream repository: ${upstreamOwner}/${repoName}`);
        try {
            await safeGitHubCall(
                () => octokit.repos.get({ owner: upstreamOwner, repo: repoName }),
                'validateUpstreamRepo'
            );
            console.log(`✅ Upstream repository validated: ${upstreamOwner}/${repoName}`);
        } catch (error: any) {
            if (error.message.includes('404') || error.message.includes('Repository or resource not found')) {
                console.log(`❌ Repository not found: ${upstreamOwner}/${repoName}`);
                res.status(404).json({ 
                    error: `Repository '${upstreamOwner}/${repoName}' not found. Please check the repository URL and ensure it exists and is accessible.`,
                    repository: `${upstreamOwner}/${repoName}`,
                    providedUrl: analysis.repositoryUrl
                });
                return;
            }
            throw error;
        }
        
        // 1. Get authenticated user's login. This will be the owner of the fork.
        const { data: authenticatedUser } = await safeGitHubCall(
            () => octokit.users.getAuthenticated(),
            'getAuthenticated'
        );
        const userLogin = authenticatedUser.login;
        
        // 2. Ensure a fork exists and is up-to-date with enhanced error handling
        console.log(`Ensuring fork exists for ${userLogin}/${repoName}...`);
        let forkReady = false;
        let forkAttempts = 0;
        const maxForkAttempts = 3;
        
        while (!forkReady && forkAttempts < maxForkAttempts) {
            try {
                await safeGitHubCall(
                    () => octokit.repos.get({ owner: userLogin, repo: repoName }),
                    'getFork'
                );
                forkReady = true;
                console.log(`✅ Fork already exists: ${userLogin}/${repoName}`);
            } catch (error: any) {
                if (error.message.includes('404') || error.message.includes('Repository or resource not found')) {
                    console.log(`Fork not found. Creating one... (attempt ${forkAttempts + 1})`);
                    try {
                        await safeGitHubCall(
                            () => octokit.repos.createFork({ owner: upstreamOwner, repo: repoName }),
                            'createFork'
                        );
                        
                        // Enhanced polling for fork readiness
                        const maxWaitMs = 45000; // 45 seconds
                        const pollIntervalMs = 3000;
                        let waited = 0;
                        
                        while (waited < maxWaitMs) {
                            try {
                                await safeGitHubCall(
                                    () => octokit.repos.get({ owner: userLogin, repo: repoName }),
                                    'checkForkReady'
                                );
                                forkReady = true;
                                console.log(`✅ Fork is ready after ${waited}ms`);
                                break;
                            } catch (err: any) {
                                if (err.message.includes('404') || err.message.includes('Repository or resource not found')) {
                                    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
                                    waited += pollIntervalMs;
                                    continue;
                                }
                                throw err;
                            }
                        }
                        
                        if (!forkReady) {
                            throw new Error('Timed out waiting for fork to be ready.');
                        }
                    } catch (forkError: any) {
                        forkAttempts++;
                        if (forkAttempts >= maxForkAttempts) {
                            throw new Error(`Failed to create fork after ${maxForkAttempts} attempts: ${forkError.message}`);
                        }
                        console.log(`Fork creation failed, retrying... (${forkAttempts}/${maxForkAttempts})`);
                        await new Promise(resolve => setTimeout(resolve, 5000)); // Wait 5 seconds before retry
                    }
                } else {
                    throw error;
                }
            }
        }
        
        if (!forkReady) {
            throw new Error('Failed to ensure fork is ready. Please try again in a few minutes.');
        }
        
        const pushOwner = userLogin; // We will always push to the user's fork/repo
        const pushRepo = repoName;

        let solution: any = null;
        let issueTitle = '';
        let issueBody = '';

        if (issueType === 'code') {
            const fileAnalysis = analysis.results.fileAnalysis.find((f: any) => f.filePath === filePath);
            const issueToFix: FileIssue | undefined = fileAnalysis?.issues.find(
                (i: FileIssue) => i.suggestion.originalCode === originalCode
            );
            if (!issueToFix) throw new Error('Could not find the specific code issue to fix.');
            solution = issueToFix.suggestion;
            issueTitle = `fix(code): Address AI suggestion in ${filePath}`;
            issueBody = `This PR was automatically generated by the AI Code Review tool to address the following issue:\n\n> ${issueToFix.message}\n\n### AI Analysis\n${solution.description}`;
        } else {
            const ghAnalysis: GitHubIssueAnalysis | undefined = analysis.results.githubIssues?.analyses.find((a: any) => a.issue.number === parseInt(issueIdentifier));
            if (!ghAnalysis) throw new Error('Could not find the specific GitHub issue to fix.');
            solution = ghAnalysis.solution;
            issueTitle = `fix(issue): Address issue #${issueIdentifier} - ${ghAnalysis.issue.title}`;
            issueBody = `This PR was automatically generated by the AI Code Review tool to address issue #${issueIdentifier}.\n\n### AI Analysis\n${solution.summary}`;
        }
        
        if (!solution || !solution.filePath || !solution.originalCode || !solution.fixedCode) {
            res.status(400).json({ error: 'No actionable code solution with a file path found.' });
            return;
        }

        // 3. Get the default branch of the UPSTREAM repo
        const { data: upstreamRepoData } = await safeGitHubCall(
            () => octokit.repos.get({ owner: upstreamOwner, repo: repoName }),
            'getUpstreamRepo'
        );
        const defaultBranch = upstreamRepoData.default_branch;

        // 4. Get latest commit SHA from the PUSH repo's default branch
        const { data: refData } = await safeGitHubCall(
            () => octokit.git.getRef({ owner: pushOwner, repo: pushRepo, ref: `heads/${defaultBranch}` }),
            'getLatestCommit'
        );
        const parentSha = refData.object.sha;

        // 5. Create new branch on the PUSH repo
        const newBranchName = `fix/ai-solution-${issueIdentifier.replace(/[^a-zA-Z0-9]/g, '-')}-${Date.now()}`;
        await safeGitHubCall(
            () => octokit.git.createRef({ owner: pushOwner, repo: pushRepo, ref: `refs/heads/${newBranchName}`, sha: parentSha }),
            'createBranch'
        );

        // 6. Get the file content from the PUSH repo
        const { data: fileData } = await safeGitHubCall(
            () => octokit.repos.getContent({ owner: pushOwner, repo: pushRepo, path: solution.filePath, ref: newBranchName }),
            'getFileContent'
        );
        if (Array.isArray(fileData) || !('content' in fileData)) throw new Error('Could not get file content.');
        const fileContent = Buffer.from(fileData.content, 'base64').toString('utf-8');

        // 7. Apply the fix
        const updatedContent = fileContent.replace(solution.originalCode, solution.fixedCode);
        if (updatedContent === fileContent) throw new Error("Couldn't apply the fix. The file may have changed since the analysis was run.");

        // 8. Create commit on the PUSH repo
        const { data: commitData } = await safeGitHubCall(
            async () => {
                const treeResult = await safeGitHubCall(
                    () => octokit.git.createTree({
                        owner: pushOwner,
                        repo: pushRepo,
                        base_tree: parentSha,
                        tree: [{ path: solution.filePath, mode: '100644', type: 'blob', content: updatedContent }],
                    }),
                    'createTree'
                );
                
                return octokit.git.createCommit({
                    owner: pushOwner,
                    repo: pushRepo,
                    message: issueTitle,
                    tree: treeResult.data.sha,
                    parents: [parentSha],
                });
            },
            'createCommit'
        );

        // 9. Update ref on the PUSH repo
        await safeGitHubCall(
            () => octokit.git.updateRef({ owner: pushOwner, repo: pushRepo, ref: `heads/${newBranchName}`, sha: commitData.sha }),
            'updateRef'
        );

        // 10. Create the Pull Request against the UPSTREAM repo
        const { data: prData } = await safeGitHubCall(
            () => octokit.pulls.create({
                owner: upstreamOwner,
                repo: repoName,
                title: issueTitle,
                head: `${userLogin}:${newBranchName}`, // Head is from the fork
                base: defaultBranch,
                body: issueBody,
            }),
            'createPullRequest'
        );
        
        console.log(`✅ PR created successfully: ${prData.html_url}`);
        res.json({ prUrl: prData.html_url });

    } catch (error: any) {
        console.error('Failed to create PR:', error);
        res.status(500).json({ error: 'Failed to create Pull Request.', message: error.message });
    }
});

// GET /api/pr/debug/:analysisId - Debug analysis data
router.get('/debug/:analysisId', (req: Request, res: Response): void => {
    try {
        const { analysisId } = req.params;
        
        const analysis = getAnalysis(analysisId);
        
        if (!analysis) {
            res.status(404).json({ 
                error: 'Analysis not found',
                analysisId: analysisId
            });
            return;
        }
        
        // Extract repository info for debugging
        const repoInfo = validateRepositoryUrl(analysis.repositoryUrl);
        
        res.json({
            analysisId: analysisId,
            repositoryUrl: analysis.repositoryUrl,
            status: analysis.status,
            createdAt: analysis.createdAt,
            repositoryInfo: repoInfo,
            hasResults: !!analysis.results,
            resultsKeys: analysis.results ? Object.keys(analysis.results) : []
        });
        
    } catch (error: any) {
        console.error('Debug error:', error);
        res.status(500).json({
            error: 'Failed to debug analysis',
            message: error.message
        });
    }
});

// GET /api/pr/test-url - Test repository URL validation
router.get('/test-url', (req: Request, res: Response): void => {
    try {
        const { url } = req.query;
        
        if (!url || typeof url !== 'string') {
            res.status(400).json({ 
                error: 'URL parameter is required',
                example: '/api/pr/test-url?url=https://github.com/owner/repo'
            });
            return;
        }
        
        const repoInfo = validateRepositoryUrl(url);
        
        if (!repoInfo) {
            res.json({
                valid: false,
                url: url,
                error: 'Invalid repository URL format',
                supportedFormats: [
                    'https://github.com/owner/repo',
                    'https://github.com/owner/repo.git',
                    'https://github.com/owner/repo/',
                    'owner/repo'
                ]
            });
            return;
        }
        
        res.json({
            valid: true,
            url: url,
            owner: repoInfo.owner,
            repo: repoInfo.repo,
            fullName: `${repoInfo.owner}/${repoInfo.repo}`
        });
        
    } catch (error: any) {
        console.error('URL test error:', error);
        res.status(500).json({
            error: 'Failed to test URL',
            message: error.message
        });
    }
});

// POST /api/fix/auto - Apply an AI fix directly to the user's repo and commit to default branch
router.post('/fix/auto', async (req: Request, res: Response): Promise<void> => {
    const { githubToken, owner, repo, filePath, originalCode, fixedCode } = req.body;
    if (!githubToken || !owner || !repo || !filePath || !originalCode || !fixedCode) {
        res.status(400).json({ error: 'Missing required parameters.' });
        return;
    }
    
    try {
        const octokit = new Octokit({ auth: githubToken });
        
        // 1. Get default branch
        const { data: repoData } = await safeGitHubCall(
            () => octokit.repos.get({ owner, repo }),
            'getRepoInfo'
        );
        const defaultBranch = repoData.default_branch;
        
        // 2. Get file content
        const { data: fileData } = await safeGitHubCall(
            () => octokit.repos.getContent({ owner, repo, path: filePath, ref: defaultBranch }),
            'getFileContent'
        );
        
        if (Array.isArray(fileData) || !('content' in fileData)) {
            throw new Error('Could not get file content.');
        }
        
        const fileContent = Buffer.from(fileData.content, 'base64').toString('utf-8');
        
        // 3. Smart fix application with fallback strategies
        let updatedContent = fileContent;
        let fixApplied = false;
        let appliedStrategy = '';
        
        // Strategy 1: Direct replacement
        if (fileContent.includes(originalCode)) {
            updatedContent = fileContent.replace(originalCode, fixedCode);
            fixApplied = true;
            appliedStrategy = 'direct_replacement';
            console.log('✅ Fix applied using direct replacement');
        } else {
            // Strategy 2: Normalized whitespace comparison
            const normalizedOriginal = originalCode.replace(/\s+/g, ' ').trim();
            const normalizedFile = fileContent.replace(/\s+/g, ' ').trim();
            
            if (normalizedFile.includes(normalizedOriginal)) {
                // Find the actual original code in the file with original whitespace
                const lines = fileContent.split('\n');
                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    if (line.replace(/\s+/g, ' ').trim().includes(normalizedOriginal)) {
                        // Replace this line with the fixed code
                        lines[i] = line.replace(originalCode, fixedCode);
                        updatedContent = lines.join('\n');
                        fixApplied = true;
                        appliedStrategy = 'normalized_whitespace';
                        console.log('✅ Fix applied using normalized whitespace matching');
                        break;
                    }
                }
            }
            
            // Strategy 3: Fuzzy matching for similar code
            if (!fixApplied) {
                const similarity = calculateSimilarity(originalCode, fileContent);
                if (similarity > 0.8) { // 80% similarity threshold
                    // Try to find the most similar section and replace it
                    const bestMatch = findBestMatch(originalCode, fileContent);
                    if (bestMatch) {
                        updatedContent = fileContent.replace(bestMatch, fixedCode);
                        fixApplied = true;
                        appliedStrategy = 'fuzzy_matching';
                        console.log(`✅ Fix applied using fuzzy matching (similarity: ${(similarity * 100).toFixed(1)}%)`);
                    }
                }
            }
        }
        
        if (!fixApplied) {
            // Provide detailed error information
            const errorDetails = {
                originalCodeLength: originalCode.length,
                fileContentLength: fileContent.length,
                originalCodePreview: originalCode.substring(0, 100) + (originalCode.length > 100 ? '...' : ''),
                fileContentPreview: fileContent.substring(0, 200) + (fileContent.length > 200 ? '...' : ''),
                suggestion: 'The file has likely been modified since the analysis. Consider re-running the analysis or applying the fix manually.'
            };
            
            throw new Error(`Couldn't apply the fix. The original code snippet was not found in the current file. ${JSON.stringify(errorDetails)}`);
        }
        
        // 4. Commit change
        await safeGitHubCall(
            () => octokit.repos.createOrUpdateFileContents({
                owner,
                repo,
                path: filePath,
                message: `fix: auto-applied AI suggestion (${appliedStrategy})`,
                content: Buffer.from(updatedContent).toString('base64'),
                sha: fileData.sha,
                branch: defaultBranch,
            }),
            'commitFix'
        );
        
        res.json({ 
            success: true, 
            message: 'Auto-fix applied and committed to the default branch.',
            strategy: appliedStrategy,
            originalLength: originalCode.length,
            fixedLength: fixedCode.length
        });
        
    } catch (error: any) {
        console.error('Failed to auto-fix:', error);
        res.status(500).json({ 
            error: 'Failed to auto-fix and commit.', 
            message: error.message,
            suggestion: 'Try re-running the analysis to get updated code suggestions, or apply the fix manually.'
        });
    }
});

// Helper function to calculate similarity between two strings
function calculateSimilarity(str1: string, str2: string): number {
    const longer = str1.length > str2.length ? str1 : str2;
    const shorter = str1.length > str2.length ? str2 : str1;
    
    if (longer.length === 0) return 1.0;
    
    const distance = levenshteinDistance(longer, shorter);
    return (longer.length - distance) / longer.length;
}

// Helper function to find the best matching substring
function findBestMatch(target: string, source: string): string | null {
    const lines = source.split('\n');
    let bestMatch = '';
    let bestSimilarity = 0;
    
    // Check each line and combinations of consecutive lines
    for (let i = 0; i < lines.length; i++) {
        // Single line
        const line = lines[i];
        const similarity = calculateSimilarity(target, line);
        if (similarity > bestSimilarity && similarity > 0.7) {
            bestSimilarity = similarity;
            bestMatch = line;
        }
        
        // Consecutive lines (up to 5 lines)
        for (let j = 2; j <= 5 && i + j <= lines.length; j++) {
            const multiLine = lines.slice(i, i + j).join('\n');
            const multiSimilarity = calculateSimilarity(target, multiLine);
            if (multiSimilarity > bestSimilarity && multiSimilarity > 0.7) {
                bestSimilarity = multiSimilarity;
                bestMatch = multiLine;
            }
        }
    }
    
    return bestSimilarity > 0.7 ? bestMatch : null;
}

// Levenshtein distance calculation
function levenshteinDistance(str1: string, str2: string): number {
    const matrix = [];
    
    for (let i = 0; i <= str2.length; i++) {
        matrix[i] = [i];
    }
    
    for (let j = 0; j <= str1.length; j++) {
        matrix[0][j] = j;
    }
    
    for (let i = 1; i <= str2.length; i++) {
        for (let j = 1; j <= str1.length; j++) {
            if (str2.charAt(i - 1) === str1.charAt(j - 1)) {
                matrix[i][j] = matrix[i - 1][j - 1];
            } else {
                matrix[i][j] = Math.min(
                    matrix[i - 1][j - 1] + 1,
                    matrix[i][j - 1] + 1,
                    matrix[i - 1][j] + 1
                );
            }
        }
    }
    
    return matrix[str2.length][str1.length];
}

export default router; 