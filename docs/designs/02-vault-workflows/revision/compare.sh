labels=('01   Signal     /     Guided access' '02   Dispatch     /     Review queue' '03   Folio     /     Access board')
for i in 0 1 2; do
 convert ${i}wide.png -crop 1360x878+0+52 +repage -resize 1120x wide$i.jpg
 convert ${i}phone.png -crop 393x834+483+74 +repage -resize x723 mob$i.jpg
 convert -size 1550x860 xc:'#242830' -font DejaVu-Sans -pointsize 28 -fill white -annotate +34+59 "${labels[$i]}" wide$i.jpg -geometry +34+96 -composite mob$i.jpg -geometry +1180+96 -composite study$i.png
done
convert study*.png -append -quality 92 ../Sealed-comparison-v2.jpg
