import { Octokit } from '@octokit/rest';
import OpenAI from 'openai';
import { CodeFile } from './gitService';

export interface RawGitHubIssue {
    id: number;
    number: number;
    title: string;
    body: string;
    state: 'open' | 'closed';
    labels: string[];
    createdAt: string;
    updatedAt: string;
    author: string;
    url: string;
    comments: GitHubComment[];
}

export interface GitHubComment {
    id: number;
    body: string;
    author: string;
    createdAt: string;
}

export interface IssueAnalysis {
    issue: RawGitHubIssue;
    category: 'bug' | 'feature' | 'enhancement' | 'documentation' | 'question' | 'other';
    priority: 'low' | 'medium' | 'high' | 'critical';
    relatedFiles: string[];
    suggestions: IssueSuggestion[];
    estimatedEffort: 'low' | 'medium' | 'high';
    codeContext: CodeContext[];
    solution: IssueSolution;
}

export interface IssueSuggestion {
    type: 'code_change' | 'new_file' | 'documentation' | 'testing' | 'refactor';
    description: string;
    filePath?: string;
    lineNumber?: number;
    codeSnippet?: string;
    suggestedChange?: string;
    reasoning: string;
}

export interface CodeContext {
    filePath: string;
    lineNumber: number;
    contextLines: string[];
    relevanceScore: number;
}

export interface IssueSolution {
    summary: string;
    filePath?: string;
    originalCode?: string;
    fixedCode?: string;
}

export class GitHubIssuesService {
    private octokit: Octokit;
    private openai: OpenAI;
    private readonly maxIssuesPerRepo = 50; // Limit to avoid rate limits
    private readonly maxCommentsPerIssue = 10;

    constructor(githubToken?: string) {
        this.octokit = new Octokit({
            auth: githubToken || process.env.GITHUB_TOKEN,
        });
        this.openai = new OpenAI({
            apiKey: process.env.OPENAI_API_KEY,
        });
    }

    async fetchRepositoryIssues(repositoryUrl: string): Promise<RawGitHubIssue[]> {
        try {
            const { owner, repo } = this.parseGitHubUrl(repositoryUrl);
            
            console.log(`🔍 Fetching issues for ${owner}/${repo}...`);

            // Fetch issues (both open and closed for comprehensive analysis)
            const issuesResponse = await this.octokit.rest.issues.listForRepo({
                owner,
                repo,
                state: 'all',
                per_page: this.maxIssuesPerRepo,
                sort: 'updated',
                direction: 'desc'
            });

            const issues: RawGitHubIssue[] = [];

            for (const issue of issuesResponse.data) {
                // Skip pull requests (GitHub API returns both issues and PRs)
                if (issue.pull_request) continue;

                // Fetch comments for each issue
                let comments: GitHubComment[] = [];
                try {
                    const commentsResponse = await this.octokit.rest.issues.listComments({
                        owner,
                        repo,
                        issue_number: issue.number,
                        per_page: this.maxCommentsPerIssue
                    });

                    comments = commentsResponse.data.map((comment) => ({
                        id: comment.id,
                        body: comment.body || '',
                        author: comment.user?.login || 'unknown',
                        createdAt: comment.created_at
                    }));
                } catch (error) {
                    console.warn(`Failed to fetch comments for issue #${issue.number}`);
                }

                issues.push({
                    id: issue.id,
                    number: issue.number,
                    title: issue.title,
                    body: issue.body || '',
                    state: issue.state as 'open' | 'closed',
                    labels: issue.labels.map((label) => {
                        if (typeof label === 'string') {
                            return label;
                        }
                        return label.name || '';
                    }),
                    createdAt: issue.created_at,
                    updatedAt: issue.updated_at,
                    author: issue.user?.login || 'unknown',
                    url: issue.html_url,
                    comments
                });

                // Add small delay to respect rate limits
                await new Promise(resolve => setTimeout(resolve, 100));
            }

            console.log(`✅ Fetched ${issues.length} issues`);
            return issues;

        } catch (error: any) {
            if (error.status === 404) {
                throw new Error('Repository not found or not accessible. Make sure the repository exists and is public.');
            }
            if (error.status === 403) {
                throw new Error('GitHub API rate limit exceeded or insufficient permissions. Please provide a GitHub token.');
            }
            throw new Error(`Failed to fetch repository issues: ${error.message}`);
        }
    }

    async analyzeIssues(issues: RawGitHubIssue[], codeFiles: CodeFile[]): Promise<IssueAnalysis[]> {
        console.log(`🔍 Analyzing ${issues.length} issues against codebase...`);

        const analyses: IssueAnalysis[] = [];

        // Process issues in batches to avoid overwhelming the AI API
        const batchSize = 3;
        for (let i = 0; i < issues.length; i += batchSize) {
            const batch = issues.slice(i, i + batchSize);
            console.log(`📊 Processing issue batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(issues.length / batchSize)}`);

            const batchAnalyses = await Promise.all(
                batch.map(issue => this.analyzeIssue(issue, codeFiles))
            );

            analyses.push(...batchAnalyses);

            // Add delay between batches
            if (i + batchSize < issues.length) {
                await new Promise(resolve => setTimeout(resolve, 2000));
            }
        }

        // Sort by priority and creation date
        analyses.sort((a, b) => {
            const priorityWeight = { critical: 4, high: 3, medium: 2, low: 1 };
            const aPriority = priorityWeight[a.priority];
            const bPriority = priorityWeight[b.priority];
            
            if (aPriority !== bPriority) {
                return bPriority - aPriority;
            }
            
            return new Date(b.issue.createdAt).getTime() - new Date(a.issue.createdAt).getTime();
        });

        console.log(`✅ Issue analysis completed`);
        return analyses;
    }

    private async analyzeIssue(issue: RawGitHubIssue, codeFiles: CodeFile[]): Promise<IssueAnalysis> {
        try {
            // Find potentially related files based on issue content
            const relatedFiles = this.findRelatedFiles(issue, codeFiles);
            
            // Get code context for related files
            const codeContext = this.extractCodeContext(issue, relatedFiles);

            // Use AI to analyze the issue and generate suggestions
            const aiAnalysis = await this.getAIIssueAnalysis(issue, codeContext);

            // Generate a rich solution from the best AI suggestion
            const solution = this.generateRichSolution(aiAnalysis.suggestions);

            return {
                issue,
                category: this.categorizeIssue(issue),
                priority: this.prioritizeIssue(issue),
                relatedFiles: relatedFiles.map(f => f.relativePath),
                suggestions: aiAnalysis.suggestions,
                estimatedEffort: aiAnalysis.estimatedEffort,
                codeContext,
                solution
            };

        } catch (error) {
            console.error(`Error analyzing issue #${issue.number}:`, error);
            
            // Return basic analysis if AI fails
            return {
                issue,
                category: this.categorizeIssue(issue),
                priority: this.prioritizeIssue(issue),
                relatedFiles: [],
                suggestions: [{
                    type: 'documentation',
                    description: 'Manual investigation required for this issue',
                    reasoning: 'Automated analysis failed - requires human review'
                }],
                estimatedEffort: 'medium',
                codeContext: [],
                solution: {
                    summary: 'Automated analysis failed. Manual investigation required.',
                }
            };
        }
    }

    private findRelatedFiles(issue: RawGitHubIssue, codeFiles: CodeFile[]): CodeFile[] {
        const searchTerms = this.extractSearchTerms(issue);
        const relatedFiles: Array<{ file: CodeFile; score: number }> = [];

        for (const file of codeFiles) {
            let score = 0;

            // Search in file path
            for (const term of searchTerms) {
                if (file.relativePath.toLowerCase().includes(term.toLowerCase())) {
                    score += 10;
                }
            }

            // Search in file content
            const content = file.content.toLowerCase();
            for (const term of searchTerms) {
                const regex = new RegExp(`\\b${term.toLowerCase()}\\b`, 'g');
                const matches = content.match(regex);
                if (matches) {
                    score += matches.length * 2;
                }
            }

            // Bonus for certain file types mentioned in issue
            if (issue.body.toLowerCase().includes(file.extension)) {
                score += 5;
            }

            if (score > 0) {
                relatedFiles.push({ file, score });
            }
        }

        // Return top 10 most relevant files
        return relatedFiles
            .sort((a, b) => b.score - a.score)
            .slice(0, 10)
            .map(rf => rf.file);
    }

    private extractSearchTerms(issue: RawGitHubIssue): string[] {
        const text = `${issue.title} ${issue.body}`.toLowerCase();
        
        // Extract potential function names, class names, file names
        const terms = new Set<string>();
        
        // Extract words that look like code identifiers
        const codePattern = /\b[a-zA-Z_][a-zA-Z0-9_]*\b/g;
        const matches = text.match(codePattern) || [];
        
        for (const match of matches) {
            if (match.length > 2 && match.length < 50) {
                terms.add(match);
            }
        }

        // Extract file paths mentioned
        const filePattern = /[\w\/\.-]+\.(js|jsx|ts|tsx|py|java|cpp|go|rs|php|rb|swift|kt|cs|html|css|json|yaml|yml)/g;
        const fileMatches = text.match(filePattern) || [];
        fileMatches.forEach(match => terms.add(match));

        // Extract quoted strings (might be error messages or function names)
        const quotedPattern = /["`']([^"`']+)["`']/g;
        let quotedMatch;
        while ((quotedMatch = quotedPattern.exec(text)) !== null) {
            if (quotedMatch[1].length > 2 && quotedMatch[1].length < 100) {
                terms.add(quotedMatch[1]);
            }
        }

        return Array.from(terms).slice(0, 20); // Limit to prevent too many terms
    }

    private extractCodeContext(issue: RawGitHubIssue, relatedFiles: CodeFile[]): CodeContext[] {
        const contexts: CodeContext[] = [];
        const searchTerms = this.extractSearchTerms(issue);

        for (const file of relatedFiles.slice(0, 5)) { // Limit to top 5 files
            const lines = file.content.split('\n');
            
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                let relevanceScore = 0;

                // Check if line contains search terms
                for (const term of searchTerms) {
                    if (line.toLowerCase().includes(term.toLowerCase())) {
                        relevanceScore += 2;
                    }
                }

                // Bonus for lines with common issue indicators
                if (line.includes('TODO') || line.includes('FIXME') || line.includes('BUG')) {
                    relevanceScore += 3;
                }

                if (relevanceScore > 0) {
                    // Get context lines around the relevant line
                    const start = Math.max(0, i - 2);
                    const end = Math.min(lines.length - 1, i + 2);
                    const contextLines = lines.slice(start, end + 1);

                    contexts.push({
                        filePath: file.relativePath,
                        lineNumber: i + 1,
                        contextLines,
                        relevanceScore
                    });
                }
            }
        }

        // Return top contexts sorted by relevance
        return contexts
            .sort((a, b) => b.relevanceScore - a.relevanceScore)
            .slice(0, 10);
    }

    private async getAIIssueAnalysis(issue: RawGitHubIssue, codeContext: CodeContext[]): Promise<{
        suggestions: IssueSuggestion[];
        estimatedEffort: 'low' | 'medium' | 'high';
    }> {
        const prompt = this.buildIssueAnalysisPrompt(issue, codeContext);

        try {
            const response = await this.openai.chat.completions.create({
                model: "gpt-4o-mini",
                messages: [
                    {
                        role: "system",
                        content: "You are an expert software engineer. Your task is to analyze a GitHub issue and relevant code snippets to propose a concrete solution. Respond ONLY with the requested JSON object."
                    },
                    {
                        role: "user",
                        content: prompt
                    }
                ],
                temperature: 0.2,
                max_tokens: 2000,
                response_format: { type: "json_object" },
            });

            const content = response.choices[0]?.message?.content;
            if (!content) {
                throw new Error('Empty response from OpenAI');
            }
            
            return JSON.parse(content);

        } catch (error: any) {
            console.error(`AI issue analysis failed for #${issue.number}:`, error);
            // Fallback to a default response on error
            return {
                suggestions: [{
                    type: 'documentation',
                    description: 'AI analysis failed for this issue.',
                    reasoning: error.message
                }],
                estimatedEffort: 'medium'
            };
        }
    }

    private buildIssueAnalysisPrompt(issue: RawGitHubIssue, codeContext: CodeContext[]): string {
        const contextString = codeContext.map(c => 
            `File: ${c.filePath} (around line ${c.lineNumber})\n\`\`\`\n${c.contextLines.join('\n')}\n\`\`\``
        ).join('\n\n');

        return `
Analyze the following GitHub issue and its related code context to generate a fix.

**GitHub Issue Title:**
${issue.title}

**GitHub Issue Body:**
${issue.body}

**Relevant Code Context:**
${contextString}

Based on the issue and code, generate a list of concrete suggestions. Prioritize a single, high-quality code change if possible.

Respond with ONLY a valid JSON object in this exact format:
{
  "suggestions": [
    {
      "type": "code_change",
      "description": "A detailed but easy-to-understand explanation of the problem and the proposed solution. Explain the 'why' using markdown.",
      "reasoning": "A brief justification for why this change is proposed.",
      "filePath": "<The path to the file that needs changing>",
      "lineNumber": <The starting line number for the change>,
      "codeSnippet": "<The ORIGINAL code that needs to be replaced.>",
      "suggestedChange": "<The NEW, corrected code that should replace the original snippet.>"
    }
  ],
  "estimatedEffort": "<low|medium|high>"
}

If a code change is not appropriate, you can suggest 'documentation', 'testing', or 'refactor' and omit the code-related fields.
If you suggest a 'code_change', all fields including 'codeSnippet' and 'suggestedChange' are mandatory.
`;
    }

    private generateRichSolution(suggestions: IssueSuggestion[]): IssueSolution {
        // Find the first and best suggestion that includes a code change
        const bestSuggestion = suggestions.find(s => s.type === 'code_change' && s.codeSnippet && s.suggestedChange);

        if (bestSuggestion) {
            return {
                summary: bestSuggestion.description,
                filePath: bestSuggestion.filePath,
                originalCode: bestSuggestion.codeSnippet,
                fixedCode: bestSuggestion.suggestedChange
            };
        }
        
        // Fallback if no code change is suggested
        return {
            summary: suggestions[0]?.description || "No specific code change was suggested. Review the issue for more details.",
        };
    }

    private categorizeIssue(issue: RawGitHubIssue): 'bug' | 'feature' | 'enhancement' | 'documentation' | 'question' | 'other' {
        const title = issue.title.toLowerCase();
        const labels = issue.labels.map(l => l.toLowerCase());
        const body = issue.body.toLowerCase();

        if (labels.some(l => l.includes('bug')) || title.includes('bug') || title.includes('error') || title.includes('fix')) {
            return 'bug';
        }
        if (labels.some(l => l.includes('feature')) || title.includes('feature') || title.includes('implement')) {
            return 'feature';
        }
        if (labels.some(l => l.includes('enhancement')) || title.includes('improve') || title.includes('enhance')) {
            return 'enhancement';
        }
        if (labels.some(l => l.includes('documentation')) || title.includes('docs') || title.includes('documentation')) {
            return 'documentation';
        }
        if (labels.some(l => l.includes('question')) || title.includes('question') || title.includes('how to')) {
            return 'question';
        }
        
        return 'other';
    }

    private prioritizeIssue(issue: RawGitHubIssue): 'low' | 'medium' | 'high' | 'critical' {
        const labels = issue.labels.map(l => l.toLowerCase());
        const title = issue.title.toLowerCase();

        // Critical indicators
        if (labels.some(l => l.includes('critical') || l.includes('urgent') || l.includes('security')) ||
            title.includes('critical') || title.includes('urgent') || title.includes('security') ||
            title.includes('crash') || title.includes('data loss')) {
            return 'critical';
        }

        // High priority indicators
        if (labels.some(l => l.includes('high') || l.includes('important') || l.includes('priority')) ||
            title.includes('blocker') || title.includes('regression') || title.includes('production')) {
            return 'high';
        }

        // Low priority indicators
        if (labels.some(l => l.includes('low') || l.includes('minor') || l.includes('nice-to-have')) ||
            title.includes('minor') || title.includes('cosmetic') || issue.state === 'closed') {
            return 'low';
        }

        return 'medium';
    }

    private parseGitHubUrl(url: string): { owner: string; repo: string } {
        const match = url.match(/github\.com\/([^\/]+)\/([^\/]+)/);
        if (!match) {
            throw new Error('Invalid GitHub URL format');
        }

        let repo = match[2];
        if (repo.endsWith('.git')) {
            repo = repo.slice(0, -4);
        }

        return {
            owner: match[1],
            repo
        };
    }
}