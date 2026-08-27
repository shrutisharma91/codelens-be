import express, { Express } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
dotenv.config();
import { analyzeRouter } from './routes/analyze';
import prRouter from './routes/pr';

const app: Express = express(); 
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors({
    origin: process.env.FRONTEND_URL || 'http://localhost:3000',
    credentials: true
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Routes
app.use('/api/analyze', analyzeRouter);
app.use('/api/pr', prRouter);

// Health check
app.get('/health', (req, res) => {
    const { getAnalysis } = require('./services/analysisStore');
    const analysisStore = (getAnalysis as any).__store || new Map();
    
    res.json({ 
        status: 'OK', 
        timestamp: new Date().toISOString(),
        system: {
            uptime: process.uptime(),
            memory: process.memoryUsage(),
            nodeVersion: process.version,
            platform: process.platform
        },
        analysis: {
            storedAnalyses: analysisStore.size,
            maxAnalyses: 100
        }
    });
});

// System status endpoint
app.get('/api/status', (req, res) => {
    try {
        const { getAnalysis } = require('./services/analysisStore');
        const analysisStore = (getAnalysis as any).__store || new Map();
        
        res.json({
            status: 'OK',
            timestamp: new Date().toISOString(),
            analysisStore: {
                size: analysisStore.size,
                maxSize: 100
            },
            memory: {
                used: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
                total: Math.round(process.memoryUsage().heapTotal / 1024 / 1024),
                external: Math.round(process.memoryUsage().external / 1024 / 1024)
            },
            uptime: Math.round(process.uptime())
        });
    } catch (error: any) {
        console.error('Status check error:', error);
        res.status(500).json({
            status: 'ERROR',
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

// Error handling middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error('Error:', err);
    res.status(500).json({
        error: 'Internal server error',
        message: err.message || 'Something went wrong'
    });
});

app.listen(PORT, () => {
    console.log(`🚀 Server is running at http://localhost:${PORT}`);
    console.log(`Health check: http://localhost:${PORT}/health`);
});

export default app;