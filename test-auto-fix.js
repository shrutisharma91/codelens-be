#!/usr/bin/env node

/**
 * Test script for the improved auto-fix functionality
 * This script demonstrates how the system handles file changes
 */

const http = require('http');

const BASE_URL = process.env.BACKEND_URL || 'http://localhost:5000';

async function makeRequest(method, endpoint, data = null) {
    return new Promise((resolve, reject) => {
        const url = `${BASE_URL}${endpoint}`;
        const options = {
            hostname: new URL(url).hostname,
            port: new URL(url).port,
            path: new URL(url).pathname,
            method: method,
            headers: {
                'Content-Type': 'application/json'
            }
        };

        const req = http.request(options, (res) => {
            let responseData = '';
            res.on('data', (chunk) => responseData += chunk);
            res.on('end', () => {
                try {
                    const json = JSON.parse(responseData);
                    resolve({ status: res.statusCode, data: json });
                } catch (e) {
                    resolve({ status: res.statusCode, data: responseData });
                }
            });
        });

        req.on('error', (err) => reject(err));

        if (data) {
            req.write(JSON.stringify(data));
        }
        req.end();
    });
}

async function testAutoFix() {
    console.log('🧪 Testing Auto-Fix Functionality\n');
    
    // Test data - simulate a scenario where file has changed
    const testData = {
        githubToken: process.env.GITHUB_TOKEN || 'your-github-token',
        owner: 'test-owner',
        repo: 'test-repo',
        filePath: 'src/example.js',
        originalCode: 'console.log("old code");',
        fixedCode: 'console.log("new improved code");'
    };
    
    console.log('1. Testing auto-fix with file changes...');
    console.log(`   File: ${testData.filePath}`);
    console.log(`   Original: ${testData.originalCode}`);
    console.log(`   Fixed: ${testData.fixedCode}\n`);
    
    try {
        const result = await makeRequest('POST', '/api/pr/fix/auto', testData);
        
        if (result.status === 200) {
            console.log('✅ Auto-fix successful!');
            console.log(`   Strategy: ${result.data.strategy}`);
            console.log(`   Original length: ${result.data.originalLength}`);
            console.log(`   Fixed length: ${result.data.fixedLength}`);
            console.log(`   Message: ${result.data.message}`);
        } else {
            console.log('❌ Auto-fix failed');
            console.log(`   Status: ${result.status}`);
            console.log(`   Error: ${result.data.error}`);
            console.log(`   Message: ${result.data.message}`);
            
            if (result.data.suggestion) {
                console.log(`   Suggestion: ${result.data.suggestion}`);
            }
        }
        
    } catch (error) {
        console.error('❌ Request failed:', error.message);
    }
    
    console.log('\n2. Testing system status...');
    try {
        const status = await makeRequest('GET', '/api/status');
        if (status.status === 200) {
            console.log('✅ System status:');
            console.log(`   Analysis store: ${status.data.analysisStore.size}/${status.data.analysisStore.maxSize}`);
            console.log(`   Memory usage: ${status.data.memory.used}MB`);
            console.log(`   Uptime: ${status.data.uptime}s`);
        } else {
            console.log('❌ Could not get system status');
        }
    } catch (error) {
        console.error('❌ Status check failed:', error.message);
    }
}

async function testRefreshAnalysis() {
    console.log('\n3. Testing analysis refresh...');
    
    const refreshData = {
        filePath: 'src/example.js',
        githubToken: process.env.GITHUB_TOKEN || 'your-github-token'
    };
    
    try {
        // Note: You'll need a valid analysis ID for this test
        const analysisId = 'your-analysis-id';
        const result = await makeRequest('POST', `/api/analyze/${analysisId}/refresh`, refreshData);
        
        if (result.status === 200) {
            console.log('✅ Analysis refresh started');
            console.log(`   Analysis ID: ${result.data.analysisId}`);
            console.log(`   File: ${result.data.filePath}`);
            console.log(`   Status: ${result.data.status}`);
        } else {
            console.log('❌ Analysis refresh failed');
            console.log(`   Error: ${result.data.error}`);
        }
    } catch (error) {
        console.error('❌ Refresh test failed:', error.message);
    }
}

// Run tests
async function runTests() {
    await testAutoFix();
    await testRefreshAnalysis();
    
    console.log('\n📋 Test Summary:');
    console.log('   - Auto-fix now supports multiple strategies for handling file changes');
    console.log('   - Direct replacement for exact matches');
    console.log('   - Normalized whitespace matching for formatting changes');
    console.log('   - Fuzzy matching for similar code (80%+ similarity)');
    console.log('   - Detailed error messages with suggestions');
    console.log('   - Analysis refresh capability for updated suggestions');
}

// Check if running directly
if (require.main === module) {
    runTests().catch(console.error);
}

module.exports = { testAutoFix, testRefreshAnalysis }; 