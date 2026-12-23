from reportlab.pdfgen import canvas
from reportlab.lib.colors import HexColor
c=canvas.Canvas('Field-brief.pdf',pagesize=(450,525))
c.setTitle('Field brief')
def label(x,y,txt,size=12,font='Helvetica'):
 c.setFillColor(HexColor('#233647'));c.setFont(font,size);c.drawString(x,y,txt)
label(35,485,'FIELDWORK   /   06',11,'Courier-Bold')
label(35,424,'Field brief',38,'Times-Roman')
label(35,393,'NORTH RANGE    •    RESEARCH TEAM',11,'Courier-Bold')
c.setFillColor(HexColor('#dce8f4'));c.rect(35,229,380,126,fill=1,stroke=0)
c.setFillColor(HexColor('#ffb785'));c.circle(312,310,24,fill=1,stroke=0)
for color,coords in [('9fbacf',[(35,280),(145,333),(245,275),(295,302),(415,235)]),('5c8096',[(35,239),(174,314),(275,260),(360,296),(415,273)]),('264b53',[(35,266),(181,242),(250,277),(415,239)])]:
 c.setFillColor(HexColor('#'+color));p=c.beginPath();p.moveTo(35,229)
 for xy in coords:p.lineTo(*xy)
 p.lineTo(415,229);p.close();c.drawPath(p,fill=1,stroke=0)
for i,s in enumerate(['A survey of alpine habitats and the changing conditions along','the northern ridge. Meet the field team at the east trailhead','at 08:00.']):label(35,185-i*22,s,14,'Times-Roman')
c.save()
