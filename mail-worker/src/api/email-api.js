import app from '../hono/hono';
import emailService from '../service/email-service';
import result from '../model/result';
import userContext from '../security/user-context';
import attService from '../service/att-service';

app.get('/email/list', async (c) => {
	const data = await emailService.list(c, c.req.query(), userContext.getUserId(c));
	return c.json(result.ok(data));
});

app.get('/email/latest', async (c) => {
	const list = await emailService.latest(c, c.req.query(), userContext.getUserId(c));
	return c.json(result.ok(list));
});

app.delete('/email/delete', async (c) => {
	await emailService.delete(c, c.req.query(), userContext.getUserId(c));
	return c.json(result.ok());
});

app.get('/email/attList', async (c) => {
	const attList = await attService.list(c, c.req.query(), userContext.getUserId(c));
	return c.json(result.ok(attList));
});

// RFC 5322 Message-ID ile eşleşen maili döner (IMAP/SMTP köprüsü yanıt
// eşleştirmesi için kullanır). Eşleşme yoksa data: null döner.
app.get('/email/byMessageId', async (c) => {
	const { messageId } = c.req.query();
	const emailRow = await emailService.selectByMessageId(c, messageId, userContext.getUserId(c));
	return c.json(result.ok(emailRow || null));
});

app.post('/email/send', async (c) => {
	const email = await emailService.send(c, await c.req.json(), userContext.getUserId(c));
	return c.json(result.ok(email));
});

app.put('/email/read', async (c) => {
	await emailService.read(c, await c.req.json(), userContext.getUserId(c));
	return c.json(result.ok());
})

app.put('/email/unread', async (c) => {
	await emailService.unread(c, await c.req.json(), userContext.getUserId(c));
	return c.json(result.ok());
})

