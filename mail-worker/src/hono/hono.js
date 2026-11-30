import { Hono } from 'hono';
const app = new Hono();

import result from '../model/result';
import { cors } from 'hono/cors';

app.use('*', cors());

app.onError((err, c) => {
	if (err.name === 'BizError') {
		console.log(err.message);
	} else {
		console.error(err);
	}

	if (err.message === `Cannot read properties of undefined (reading 'get')`) {
		return c.json(result.fail('KV veritabanı bağlanmamış', 502));
	}

	if (err.message === `Cannot read properties of undefined (reading 'put')`) {
		return c.json(result.fail('KV veritabanı bağlanmamış', 502));
	}

	if (err.message === `Cannot read properties of undefined (reading 'prepare')`) {
		return c.json(result.fail('D1 veritabanı bağlanmamış', 502));
	}

	if (err.message?.includes('D1_ERROR: no such column')) {
		return c.json(result.fail('Lütfen veritabanını dokümantasyona göre güncelleyin', 502));
	}

	return c.json(result.fail(err.message, err.code));
});

export default app;


